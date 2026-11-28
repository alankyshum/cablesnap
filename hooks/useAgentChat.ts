import * as Clipboard from "expo-clipboard";
import { useIsFocused } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/bna-toast";
import { buildAgentSnapshot } from "@/lib/agent-access-snapshot";
import { acknowledgeAgentChat, createAgentChat, pollAgentChat } from "@/lib/agent-access-client";
import { createLocalAgentChat, latestLocalAgentChat, localAgentMessages, storeAgentMessages } from "@/lib/db/agent-chat";
import type { AgentChatRow, AgentMessageRow } from "@/lib/db/schema";

const DEFAULT_SCOPE = { sessions: true, templates: true, exerciseLibrary: true, personalRecords: true };

export function useAgentChat() {
  const focused = useIsFocused();
  const toast = useToast();
  const [chat, setChat] = useState<AgentChatRow | null>(null);
  const [messages, setMessages] = useState<AgentMessageRow[]>([]);
  const [busy, setBusy] = useState(false);

  const refreshMessages = useCallback(async (current: AgentChatRow) => {
    setMessages(await localAgentMessages(current.id));
  }, []);

  useEffect(() => {
    void latestLocalAgentChat().then(async (stored) => {
      setChat(stored);
      if (stored) await refreshMessages(stored);
    });
  }, [refreshMessages]);

  const poll = useCallback(async () => {
    if (!chat || chat.expires_at <= Date.now()) return;
    const result = await pollAgentChat(
      { sessionId: chat.relay_session_id, ownerToken: chat.owner_token },
      chat.last_seq,
    );
    await storeAgentMessages(chat, result.messages);
    if (result.messages.length > 0) {
      const updated = { ...chat, last_seq: Math.max(chat.last_seq, ...result.messages.map((item) => item.seq)), expires_at: result.expiresAt };
      await acknowledgeAgentChat({ sessionId: chat.relay_session_id, ownerToken: chat.owner_token }, updated.last_seq);
      setChat(updated);
      await refreshMessages(updated);
    }
  }, [chat, refreshMessages]);

  useEffect(() => {
    if (!focused || !chat || chat.expires_at <= Date.now()) return;
    const initial = setTimeout(() => { void poll().catch(() => undefined); }, 0);
    const timer = setInterval(() => { void poll().catch(() => undefined); }, 2000);
    return () => { clearTimeout(initial); clearInterval(timer); };
  }, [chat, focused, poll]);

  const copyPrompt = async () => {
    setBusy(true);
    try {
      let active = chat;
      if (!active || active.expires_at <= Date.now()) {
        const snapshot = await buildAgentSnapshot({ days: 90, scope: DEFAULT_SCOPE });
        const created = await createAgentChat(snapshot);
        active = await createLocalAgentChat(created);
        setChat(active);
        setMessages([]);
      }
      await Clipboard.setStringAsync(active.prompt);
      toast.success("Agent prompt copied");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not start agent chat");
    } finally {
      setBusy(false);
    }
  };

  return { chat, messages, busy, copyPrompt };
}
