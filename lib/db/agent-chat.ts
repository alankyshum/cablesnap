import { asc, desc, eq } from "drizzle-orm";
import type { AgentChatMessage, AgentChatSession } from "@/lib/agent-access-client";
import { getDrizzle } from "./helpers";
import { agentChats, agentMessages, type AgentChatRow, type AgentMessageRow } from "./schema";

export async function createLocalAgentChat(session: AgentChatSession): Promise<AgentChatRow> {
  const db = await getDrizzle();
  const row = {
    id: crypto.randomUUID(),
    relay_session_id: session.sessionId,
    owner_token: session.ownerToken,
    agent_url: session.agentUrl,
    prompt: session.prompt,
    expires_at: session.expiresAt,
    last_seq: 0,
    created_at: Date.now(),
  };
  await db.insert(agentChats).values(row);
  return row;
}

export async function latestLocalAgentChat(): Promise<AgentChatRow | null> {
  const db = await getDrizzle();
  return db.select().from(agentChats).orderBy(desc(agentChats.created_at)).limit(1).get() ?? null;
}

export async function localAgentMessages(chatId: string): Promise<AgentMessageRow[]> {
  const db = await getDrizzle();
  return db.select().from(agentMessages).where(eq(agentMessages.chat_id, chatId)).orderBy(asc(agentMessages.seq)).all();
}

export async function storeAgentMessages(chat: AgentChatRow, messages: AgentChatMessage[]): Promise<void> {
  if (messages.length === 0) return;
  const db = await getDrizzle();
  for (const message of messages) {
    await db.insert(agentMessages).values({
      id: crypto.randomUUID(),
      chat_id: chat.id,
      relay_message_id: message.id,
      role: message.role,
      content: message.text,
      seq: message.seq,
      created_at: Date.parse(message.createdAt),
    }).onConflictDoNothing();
  }
  const lastSeq = Math.max(chat.last_seq, ...messages.map((message) => message.seq));
  await db.update(agentChats).set({ last_seq: lastSeq }).where(eq(agentChats.id, chat.id));
}
