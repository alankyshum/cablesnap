import * as Clipboard from "expo-clipboard";
import { useIsFocused } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useToast } from "@/components/ui/bna-toast";
import { buildAgentSnapshot } from "@/lib/agent-access-snapshot";
import {
  acknowledgeAgentChat, createAgentChat, pollAgentChat, renewAgentChat, sendAgentChatMessage,
} from "@/lib/agent-access-client";
import { loadAgentChatCredential, saveAgentChatCredential } from "@/lib/agent-chat-credentials";
import {
  createLocalAgentChat, latestLocalAgentChat, localAgentChats, localAgentMessages,
  setAgentMessageOutcome, storeAgentMessages, updateLocalAgentChat,
} from "@/lib/db/agent-chat";
import { getAgentExerciseNames, importAgentTemplate } from "@/lib/db/agent-access";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";
import type { AgentTemplateProposal } from "@/shared/agent-access";

const DEFAULT_SCOPE = { sessions: true, templates: true, exerciseLibrary: true, personalRecords: true };
export type AgentChatStatus = "waiting" | "connected" | "expired" | "error";

export function useAgentChat() {
  const focused = useIsFocused();
  const toast = useToast();
  const [chat, setChat] = useState<AgentChatRow | null>(null);
  const [chats, setChats] = useState<AgentChatRow[]>([]);
  const [messages, setMessages] = useState<AgentMessageRow[]>([]);
  const [exerciseNames, setExerciseNames] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());

  const refreshHistory = useCallback(async (selected: AgentChatRow | null) => {
    setChats(await localAgentChats());
    setMessages(selected ? await localAgentMessages(selected.id) : []);
  }, []);

  useEffect(() => {
    void latestLocalAgentChat().then(async (stored) => {
      if (stored) {
        setChat(stored);
        await refreshHistory(stored);
      }
    });
    void getAgentExerciseNames().then(setExerciseNames).catch(() => setExerciseNames({}));
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [refreshHistory]);

  const session = useCallback(async (current: AgentChatRow) => {
    const ownerToken = await loadAgentChatCredential(current.id);
    if (!ownerToken) throw new Error("This chat's owner credential is unavailable.");
    return { sessionId: current.relay_session_id, ownerToken };
  }, []);

  const poll = useCallback(async () => {
    if (!chat || chat.expires_at <= Date.now()) return;
    try {
      const owner = await session(chat);
      const result = await pollAgentChat(owner, chat.last_seq);
      await storeAgentMessages(chat, result.messages);
      if (result.messages.length > 0) {
        const updated = {
          ...chat, last_seq: Math.max(chat.last_seq, ...result.messages.map((item) => item.seq)),
          expires_at: result.expiresAt,
        };
        await acknowledgeAgentChat(owner, updated.last_seq);
        setChat(updated);
        await refreshHistory(updated);
      }
      setError(false);
    } catch {
      setError(true);
    }
  }, [chat, refreshHistory, session]);

  useEffect(() => {
    if (!focused || !chat || chat.expires_at <= Date.now()) return;
    const initial = setTimeout(() => { void poll(); }, 0);
    const timer = setInterval(() => { void poll(); }, 1000);
    const expiry = setTimeout(() => setNow(Date.now()), Math.max(0, chat.expires_at - Date.now()));
    return () => { clearTimeout(initial); clearInterval(timer); clearTimeout(expiry); };
  }, [chat, focused, poll]);

  const start = useCallback(async (copy = true) => {
    setBusy(true);
    try {
      const snapshot = await buildAgentSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const created = await createAgentChat(snapshot);
      const active = await createLocalAgentChat(created);
      await saveAgentChatCredential(active.id, created.ownerToken);
      setChat(active);
      await refreshHistory(active);
      setError(false);
      if (copy) { await Clipboard.setStringAsync(active.prompt); toast.success("Prompt copied"); }
    } catch (caught) {
      setError(true);
      toast.error(caught instanceof Error ? caught.message : "Couldn't connect to your agent. Check your connection and try again.");
    } finally { setBusy(false); }
  }, [refreshHistory, toast]);

  const selectChat = useCallback(async (selected: AgentChatRow) => {
    if (selected.expires_at > Date.now()) {
      setChat(selected);
      setError(false);
      await refreshHistory(selected);
      return;
    }
    setBusy(true);
    try {
      const snapshot = await buildAgentSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const renewed = await renewAgentChat(await session(selected), snapshot);
      await updateLocalAgentChat(selected.id, { expires_at: renewed.expiresAt });
      const updated = { ...selected, expires_at: renewed.expiresAt };
      setChat(updated);
      setError(false);
      await refreshHistory(updated);
    } catch (caught) {
      setChat(selected);
      setError(true);
      toast.error(caught instanceof Error ? caught.message : "Couldn't renew this chat.");
    } finally { setBusy(false); }
  }, [refreshHistory, session, toast]);

  const copyPrompt = useCallback(async () => {
    if (!chat) return start();
    try { await Clipboard.setStringAsync(chat.prompt); toast.success("Prompt copied"); }
    catch { toast.error("Prompt couldn't be copied. Try again."); }
  }, [chat, start, toast]);

  const renew = useCallback(async () => {
    if (!chat) return;
    setBusy(true);
    try {
      const snapshot = await buildAgentSnapshot({ days: 90, scope: DEFAULT_SCOPE });
      const renewed = await renewAgentChat(await session(chat), snapshot);
      await updateLocalAgentChat(chat.id, { expires_at: renewed.expiresAt });
      const updated = { ...chat, expires_at: renewed.expiresAt };
      setChat(updated);
      await refreshHistory(updated);
      setError(false);
    } catch (caught) { setError(true); toast.error(caught instanceof Error ? caught.message : "Couldn't renew this chat."); }
    finally { setBusy(false); }
  }, [chat, refreshHistory, session, toast]);

  const send = useCallback(async (text: string) => {
    if (!chat || !text.trim() || chat.expires_at <= Date.now()) return false;
    setBusy(true);
    try {
      const sent = await sendAgentChatMessage(await session(chat), { kind: "text", text: text.trim() });
      await storeAgentMessages(chat, [sent]);
      await refreshHistory(chat);
      setError(false);
      return true;
    } catch { setError(true); toast.error("Message not sent. Tap Retry."); return false; }
    finally { setBusy(false); }
  }, [chat, refreshHistory, session, toast]);

  const respondToProposal = useCallback(async (message: AgentMessageRow, outcome: "approved" | "rejected") => {
    if (!chat || message.kind !== "proposal" || !message.proposal_json) return;
    setBusy(true);
    setProposalErrors((current) => ({ ...current, [message.id]: "" }));
    try {
      const proposal = JSON.parse(message.proposal_json) as AgentTemplateProposal;
      if (outcome === "approved") await importAgentTemplate(proposal);
      await setAgentMessageOutcome(message.id, outcome);
      await sendAgentChatMessage(await session(chat), {
        kind: "event", text: outcome === "approved" ? `Approved template proposal: ${proposal.template.name}` : `Rejected template proposal: ${proposal.template.name}`,
      });
      await refreshHistory(chat);
      setError(false);
      toast.success(outcome === "approved" ? `Approved · ${proposal.template.name} added to Templates` : "Proposal rejected");
    } catch (caught) {
      const failure = caught instanceof Error ? caught.message : "Couldn't import this template. Try again.";
      setProposalErrors((current) => ({ ...current, [message.id]: failure }));
      toast.error(failure);
    } finally { setBusy(false); }
  }, [chat, refreshHistory, session, toast]);

  const status: AgentChatStatus = useMemo(() => {
    if (error) return "error";
    if (chat && chat.expires_at <= now) return "expired";
    if (messages.some((message) => message.role === "agent" || message.kind === "proposal")) return "connected";
    return "waiting";
  }, [chat, error, messages, now]);

  return { chat, chats, messages, exerciseNames, proposalErrors, busy, status, start, selectChat, copyPrompt, renew, send, respondToProposal, retry: poll, now };
}
