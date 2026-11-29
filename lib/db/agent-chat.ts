import { asc, desc, eq } from "drizzle-orm";
import type { AgentChatMessage, AgentChatSession } from "@/lib/agent-access-client";
import { saveAgentChatCredential } from "@/lib/agent-chat-credentials";
import { uuid } from "@/lib/uuid";
import { getDrizzle } from "./helpers";
import { agentChats, agentMessages, type AgentChatRow, type AgentMessageRow } from "./schema";

export async function createLocalAgentChat(session: AgentChatSession): Promise<AgentChatRow> {
  const db = await getDrizzle();
  const row = {
    id: uuid(), relay_session_id: session.sessionId, owner_token: "",
    agent_url: session.agentUrl, prompt: session.prompt, expires_at: session.expiresAt,
    last_seq: 0, created_at: Date.now(),
  };
  await saveAgentChatCredential(row.id, session.ownerToken);
  await db.insert(agentChats).values(row);
  return row;
}

export async function localAgentChats(): Promise<AgentChatRow[]> {
  const db = await getDrizzle();
  const rows = db.select().from(agentChats).orderBy(desc(agentChats.created_at)).all();
  for (const row of rows) {
    if (!row.owner_token) continue;
    await saveAgentChatCredential(row.id, row.owner_token);
    await db.update(agentChats).set({ owner_token: "" }).where(eq(agentChats.id, row.id));
    row.owner_token = "";
  }
  return rows;
}

export async function latestLocalAgentChat(): Promise<AgentChatRow | null> {
  const rows = await localAgentChats();
  return rows[0] ?? null;
}

export async function localAgentMessages(chatId: string): Promise<AgentMessageRow[]> {
  const db = await getDrizzle();
  return db.select().from(agentMessages).where(eq(agentMessages.chat_id, chatId)).orderBy(asc(agentMessages.created_at)).all();
}

export async function storeAgentMessages(chat: AgentChatRow, messages: AgentChatMessage[]): Promise<void> {
  if (messages.length === 0) return;
  const db = await getDrizzle();
  for (const message of messages) {
    await db.insert(agentMessages).values({
      id: uuid(), chat_id: chat.id, relay_message_id: message.id,
      role: message.role, kind: message.kind, content: message.text,
      proposal_json: message.proposal ? JSON.stringify(message.proposal) : null,
      outcome: message.proposal ? "pending" : "none", seq: message.seq, created_at: Date.parse(message.createdAt),
    }).onConflictDoNothing();
  }
  const incomingSeqs = messages.filter((message) => message.role === "agent").map((message) => message.seq);
  if (incomingSeqs.length > 0) {
    const lastSeq = Math.max(chat.last_seq, ...incomingSeqs);
    await db.update(agentChats).set({ last_seq: lastSeq }).where(eq(agentChats.id, chat.id));
  }
}

export async function updateLocalAgentChat(chatId: string, values: Partial<Pick<AgentChatRow, "expires_at" | "prompt">>): Promise<void> {
  const db = await getDrizzle();
  await db.update(agentChats).set(values).where(eq(agentChats.id, chatId));
}

export async function setAgentMessageOutcome(messageId: string, outcome: "approved" | "rejected"): Promise<void> {
  const db = await getDrizzle();
  await db.update(agentMessages).set({ outcome }).where(eq(agentMessages.id, messageId));
}
