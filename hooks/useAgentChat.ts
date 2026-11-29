import * as Clipboard from "expo-clipboard";
import { useIsFocused } from "@react-navigation/native";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { useToast } from "@/components/ui/bna-toast";
import { buildAgentChatSnapshot } from "@/lib/agent-access-snapshot";
import {
  acknowledgeAgentChat, createAgentChat, leaveAgentChat, pollAgentChat, renewAgentChat, sendAgentChatMessage,
} from "@/lib/agent-access-client";
import { loadAgentChatCredential, saveAgentChatCredential } from "@/lib/agent-chat-credentials";
import {
  createLocalAgentChat, latestLocalAgentChat, localAgentChats, localAgentMessages,
  setAgentMessageOutcome, storeAgentMessages, updateLocalAgentChat,
} from "@/lib/db/agent-chat";
import { getAgentExerciseNames, importAgentTemplate } from "@/lib/db/agent-access";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";
import { bumpQueryVersion } from "@/lib/query";
import type { AgentTemplateProposal } from "@/shared/agent-access";

const DEFAULT_SCOPE = { sessions: true, templates: true, exerciseLibrary: true, personalRecords: true };
const AGENT_READ_STALE_MS = 60_000;
export type AgentChatStatus = "waiting" | "connected" | "idle" | "expired" | "error";

type FailureAction = "poll" | "renew" | null;

function isExpiredRelayError(caught: unknown): boolean {
  return typeof caught === "object" && caught !== null && "status" in caught && caught.status === 410;
}

export function useAgentChat() {
  const focused = useIsFocused();
  const queryClient = useQueryClient();
  const { error: toastError, success: toastSuccess } = useToast();
  const [chat, setChat] = useState<AgentChatRow | null>(null);
  const [chats, setChats] = useState<AgentChatRow[]>([]);
  const [messages, setMessages] = useState<AgentMessageRow[]>([]);
  const [exerciseNames, setExerciseNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({});
  const [agentReadAt, setAgentReadAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const selectedId = useRef<string | null>(null);
  const activeChat = useRef<AgentChatRow | null>(null);
  const pollController = useRef<AbortController | null>(null);
  const pollFailures = useRef(0);
  const proposalActions = useRef(new Set<string>());
  const nextPollAt = useRef(0);
  const chatActive = useRef(false);
  const failureAction = useRef<FailureAction>(null);
  const outageNotified = useRef(false);
  useEffect(() => { activeChat.current = chat; }, [chat]);

  const refreshHistory = useCallback(async (selected: AgentChatRow | null) => {
    setChats(await localAgentChats());
    setMessages(selected ? await localAgentMessages(selected.id) : []);
  }, []);

  const session = useCallback(async (current: AgentChatRow) => {
    const ownerToken = await loadAgentChatCredential(current.id);
    if (!ownerToken) throw new Error("This chat's owner credential is unavailable.");
    return { sessionId: current.relay_session_id, ownerToken };
  }, []);

  const stopPolling = useCallback(() => {
    pollController.current?.abort();
    pollController.current = null;
  }, []);

  const leave = useCallback(async (current: AgentChatRow) => {
    try { await leaveAgentChat(await session(current)); }
    catch { console.warn("Could not clear Agent chat presence."); }
  }, [session]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setAppActive(state === "active"));
    void latestLocalAgentChat().then(async (stored) => {
      if (stored) {
        selectedId.current = stored.id;
        setChat(stored);
        await refreshHistory(stored);
      }
    });
    void getAgentExerciseNames().then(setExerciseNames).catch(() => setExerciseNames({}));
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(timer); subscription.remove(); };
  }, [refreshHistory]);

  const reportFailure = useCallback((action: Exclude<FailureAction, null>, caught: unknown) => {
    failureAction.current = action;
    setError(true);
    if (!outageNotified.current) {
      outageNotified.current = true;
      toastError(caught instanceof Error ? caught.message : "Couldn't connect to your agent. Check your connection and try again.");
    }
  }, [toastError]);

  const reportRecovery = useCallback((action: FailureAction = null) => {
    pollFailures.current = 0;
    nextPollAt.current = 0;
    if (action === "poll" && failureAction.current === "renew") return;
    failureAction.current = null;
    outageNotified.current = false;
    setError(false);
  }, []);

  const markExpired = useCallback(async (target: AgentChatRow) => {
    const expiresAt = Date.now();
    await updateLocalAgentChat(target.id, { expires_at: expiresAt });
    if (selectedId.current === target.id) {
      setChat({ ...target, expires_at: expiresAt });
      setNow(expiresAt);
    }
    failureAction.current = null;
    outageNotified.current = false;
    setError(false);
  }, []);

  const applyPollResult = useCallback(async (target: AgentChatRow, result: Awaited<ReturnType<typeof pollAgentChat>>, controller: AbortController) => {
    const stale = () => controller.signal.aborted || selectedId.current !== target.id;
    if (stale()) return false;
    setAgentReadAt(typeof result.agentReadAt === "number" ? result.agentReadAt : null);
    await storeAgentMessages(target, result.messages);
    if (stale()) return false;
    let updated = target;
    if (result.messages.length > 0) {
      updated = { ...target, last_seq: Math.max(target.last_seq, ...result.messages.map((item) => item.seq)), expires_at: result.expiresAt };
      await acknowledgeAgentChat(await session(target), updated.last_seq);
      if (stale()) return false;
      setChat(updated);
    }
    await refreshHistory(updated);
    reportRecovery("poll");
    return true;
  }, [refreshHistory, reportRecovery, session]);

  const poll = useCallback(async (force = false) => {
    if (!force && Date.now() < nextPollAt.current) return;
    if (pollController.current || !chat || chat.expires_at <= Date.now()) return;
    const target = chat;
    const controller = new AbortController();
    pollController.current = controller;
    try {
      const owner = await session(target);
      const result = await pollAgentChat(owner, target.last_seq, true, controller.signal);
      await applyPollResult(target, result, controller);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (isExpiredRelayError(caught)) {
        await markExpired(target);
        return;
      }
      pollFailures.current += 1;
      nextPollAt.current = Date.now() + Math.min(30_000, 1000 * 2 ** (pollFailures.current - 1));
      if (pollFailures.current >= 2) reportFailure("poll", caught);
    } finally {
      if (pollController.current === controller) pollController.current = null;
    }
  }, [applyPollResult, chat, markExpired, reportFailure, session]);

  useEffect(() => {
    if (!focused || !appActive || !chat || chat.expires_at <= Date.now()) return;
    const initial = setTimeout(() => { void poll(); }, 0);
    const timer = setInterval(() => { void poll(); }, 1000);
    const expiry = setTimeout(() => setNow(Date.now()), Math.max(0, chat.expires_at - Date.now()));
    return () => { clearTimeout(initial); clearInterval(timer); clearTimeout(expiry); };
  }, [appActive, chat, focused, poll]);

  useEffect(() => {
    if (focused && appActive) return;
    stopPolling();
    if (!focused && chat) void leave(chat);
  }, [appActive, chat, focused, leave, stopPolling]);

  useEffect(() => () => {
    stopPolling();
    if (activeChat.current) void leave(activeChat.current);
  }, [leave, stopPolling]);

  const start = useCallback(async (copy = true) => {
    stopPolling();
    setBusy(true);
    try {
      const snapshot = await buildAgentChatSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const created = await createAgentChat(snapshot);
      const active = await createLocalAgentChat(created);
      await saveAgentChatCredential(active.id, created.ownerToken);
      selectedId.current = active.id;
      setAgentReadAt(null);
      setChat(active);
      await refreshHistory(active);
      reportRecovery();
      if (copy) { await Clipboard.setStringAsync(active.prompt); toastSuccess("Prompt copied"); }
    } catch (caught) { reportFailure("renew", caught); }
    finally { setBusy(false); }
  }, [refreshHistory, reportFailure, reportRecovery, stopPolling, toastSuccess]);

  const selectChat = useCallback(async (selected: AgentChatRow) => {
    stopPolling();
    if (chat && chat.id !== selected.id) void leave(chat);
    selectedId.current = selected.id;
    setAgentReadAt(null);
    setBusy(true);
    try {
      const snapshot = await buildAgentChatSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const renewed = await renewAgentChat(await session(selected), snapshot);
      await updateLocalAgentChat(selected.id, { expires_at: renewed.expiresAt });
      const updated = { ...selected, expires_at: renewed.expiresAt };
      setChat(updated);
      reportRecovery();
      await refreshHistory(updated);
    } catch (caught) {
      setChat(selected);
      await refreshHistory(selected);
      if (isExpiredRelayError(caught)) await markExpired(selected);
      else reportFailure("renew", caught);
    } finally { setBusy(false); }
  }, [chat, leave, markExpired, refreshHistory, reportFailure, reportRecovery, session, stopPolling]);

  const copyPrompt = useCallback(async () => {
    if (!chat) return start();
    try { await Clipboard.setStringAsync(chat.prompt); toastSuccess("Prompt copied"); }
    catch { toastError("Prompt couldn't be copied. Try again."); }
  }, [chat, start, toastError, toastSuccess]);

  const renew = useCallback(async () => {
    if (!chat) return;
    const target = chat;
    setBusy(true);
    try {
      const snapshot = await buildAgentChatSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const renewed = await renewAgentChat(await session(target), snapshot);
      await updateLocalAgentChat(target.id, { expires_at: renewed.expiresAt });
      if (selectedId.current !== target.id) return;
      const updated = { ...target, expires_at: renewed.expiresAt };
      setChat(updated);
      await refreshHistory(updated);
      reportRecovery();
    } catch (caught) {
      if (isExpiredRelayError(caught)) await markExpired(target);
      else reportFailure("renew", caught);
    } finally { setBusy(false); }
  }, [chat, markExpired, refreshHistory, reportFailure, reportRecovery, session]);

  useEffect(() => {
    const active = focused && appActive;
    if (!active) { chatActive.current = false; return; }
    if (!chat || chatActive.current) return;
    chatActive.current = true;
    void renew();
  }, [appActive, chat, focused, renew]);

  const retry = useCallback(async () => {
    if (failureAction.current === "renew") return renew();
    nextPollAt.current = 0;
    pollFailures.current = 0;
    return poll(true);
  }, [poll, renew]);

  const send = useCallback(async (text: string) => {
    if (!chat || !text.trim() || chat.expires_at <= Date.now()) return false;
    setBusy(true);
    try {
      const sent = await sendAgentChatMessage(await session(chat), { kind: "text", text: text.trim() });
      await storeAgentMessages(chat, [sent]);
      await refreshHistory(chat);
      reportRecovery();
      return true;
    } catch (caught) {
      if (isExpiredRelayError(caught)) { await markExpired(chat); return false; }
      reportFailure("poll", new Error("Message not sent. Tap Retry.")); return false;
    } finally { setBusy(false); }
  }, [chat, markExpired, refreshHistory, reportFailure, reportRecovery, session]);

  const respondToProposal = useCallback(async (message: AgentMessageRow, outcome: "approved" | "rejected") => {
    if (!chat || message.kind !== "proposal" || !message.proposal_json || proposalActions.current.has(message.id)) return;
    proposalActions.current.add(message.id);
    setBusy(true);
    setProposalErrors((current) => ({ ...current, [message.id]: "" }));
    try {
      const proposal = JSON.parse(message.proposal_json) as AgentTemplateProposal;
      if (outcome === "approved" && message.outcome !== "approved") {
        await importAgentTemplate(proposal, message.id);
        bumpQueryVersion("home");
        await queryClient.invalidateQueries({ queryKey: ["home"] });
      }
      if (message.outcome !== outcome) { await setAgentMessageOutcome(message.id, outcome); await refreshHistory(chat); }
      await sendAgentChatMessage(await session(chat), { kind: "event", text: outcome === "approved" ? `Approved template proposal: ${proposal.template.name}` : `Rejected template proposal: ${proposal.template.name}`, idempotencyKey: `${message.id}:${outcome}` });
      reportRecovery();
      toastSuccess(outcome === "approved" ? `Approved · ${proposal.template.name} added to Templates` : "Proposal rejected");
    } catch (caught) {
      if (isExpiredRelayError(caught)) await markExpired(chat);
      else {
        const failure = caught instanceof Error ? caught.message : "Couldn't import this template. Try again.";
        setProposalErrors((current) => ({ ...current, [message.id]: failure }));
        toastError(failure);
      }
    } finally {
      proposalActions.current.delete(message.id);
      setBusy(false);
    }
  }, [chat, markExpired, queryClient, refreshHistory, reportRecovery, session, toastError, toastSuccess]);

  const status: AgentChatStatus = useMemo(() => {
    if (error) return "error";
    if (chat && chat.expires_at <= now) return "expired";
    if (agentReadAt !== null) return now - agentReadAt <= AGENT_READ_STALE_MS ? "connected" : "idle";
    return messages.some((message) => message.role === "agent" || message.kind === "proposal") ? "idle" : "waiting";
  }, [agentReadAt, chat, error, messages, now]);

  return { chat, chats, messages, exerciseNames, proposalErrors, busy, status, start, selectChat, copyPrompt, renew, send, respondToProposal, retry, now };
}
