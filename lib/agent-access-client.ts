import Constants from "expo-constants";
import type { AgentSnapshot, AgentTemplateProposal } from "@/shared/agent-access";

export type AgentProposal = {
  id: string;
  submittedAt: string;
  proposal: AgentTemplateProposal;
};
export type AgentSession = {
  sessionId: string;
  expiresAt: number;
  ownerToken: string;
  agentToken: string;
  agentUrl: string;
  proposalUrl: string;
  prompt: string;
};

export type AgentChatSession = {
  sessionId: string;
  expiresAt: number;
  ownerToken: string;
  agentUrl: string;
  prompt: string;
};

export type AgentChatMessage = {
  id: string;
  seq: number;
  role: "user" | "agent";
  kind: "text" | "proposal" | "event";
  text: string;
  createdAt: string;
  proposal?: AgentTemplateProposal;
};

export const AGENT_RELAY_ORIGIN = "https://cablesnap-agent-relay.alankyshum.workers.dev";

export class AgentRelayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AgentRelayError";
  }
}

export function resolveAgentRelayOrigin(candidate?: string, allowLocal = __DEV__): string {
  if (candidate === undefined) return AGENT_RELAY_ORIGIN;
  try {
    const url = new URL(candidate);
    const isProduction = url.origin === AGENT_RELAY_ORIGIN;
    const isLocal = allowLocal && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((isProduction || isLocal) && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password) {
      return url.origin;
    }
  } catch {
    // Reject invalid or non-allowlisted origins below.
  }
  throw new Error("Agent access relay origin is not allowed.");
}

export function agentRelayBase(): string {
  const configured = Constants.expoConfig?.extra?.agentRelayUrl;
  return resolveAgentRelayOrigin(typeof configured === "string" ? configured : undefined);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${agentRelayBase()}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new AgentRelayError(body?.error || `Agent access request failed (${response.status})`, response.status);
  }
  return response.json() as Promise<T>;
}

export async function createAgentSession(snapshot: AgentSnapshot, ttlSeconds?: number): Promise<AgentSession> {
  return request<AgentSession>("/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ snapshot, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) }),
  });
}

export async function createAgentChat(snapshot: AgentSnapshot): Promise<AgentChatSession> {
  return request<AgentChatSession>("/v2/chats", {
    method: "POST",
    body: JSON.stringify({ snapshot }),
  });
}

export async function acknowledgeAgentChat(session: Pick<AgentChatSession, "sessionId" | "ownerToken">, through: number): Promise<void> {
  await request(`/v2/chats/${session.sessionId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.ownerToken}` },
    body: JSON.stringify({ through }),
  });
}

export async function pollAgentChat(session: Pick<AgentChatSession, "sessionId" | "ownerToken">, after: number, longPoll = false, signal?: AbortSignal) {
  return request<{ expiresAt: number; agentReadAt: number | null; messages: AgentChatMessage[] }>(
    `/v2/chats/${session.sessionId}/messages?after=${Math.max(0, after)}${longPoll ? "&wait=25" : ""}`,
    { method: "GET", headers: { Authorization: `Bearer ${session.ownerToken}` }, signal },
  );
}

export async function leaveAgentChat(session: Pick<AgentChatSession, "sessionId" | "ownerToken">): Promise<void> {
  const response = await fetch(`${agentRelayBase()}/v2/chats/${session.sessionId}/presence`, {
    method: "DELETE", headers: { Authorization: `Bearer ${session.ownerToken}` },
  });
  if (!response.ok && response.status !== 410) throw new Error(`Could not leave Agent chat (${response.status})`);
}

export async function pollAgentSession(session: Pick<AgentSession, "sessionId" | "ownerToken">) {
  return request<{ expiresAt: number; proposals: AgentProposal[] }>(
    `/v1/sessions/${session.sessionId}/proposals`,
    { method: "GET", headers: { Authorization: `Bearer ${session.ownerToken}` } },
  );
}

export async function revokeAgentSession(session: Pick<AgentSession, "sessionId" | "ownerToken">): Promise<void> {
  const response = await fetch(`${agentRelayBase()}/v1/sessions/${session.sessionId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${session.ownerToken}` },
  });
  if (!response.ok) throw new Error(`Could not revoke Agent access (${response.status})`);
}


export async function renewAgentChat(session: Pick<AgentChatSession, "sessionId" | "ownerToken">, snapshot: AgentSnapshot) {
  return request<{ expiresAt: number }>(`/v2/chats/${session.sessionId}/renew`, {
    method: "POST", headers: { Authorization: `Bearer ${session.ownerToken}` }, body: JSON.stringify({ snapshot }),
  });
}

export async function sendAgentChatMessage(
  session: Pick<AgentChatSession, "sessionId" | "ownerToken">,
  body: { kind: "text" | "event"; text: string; idempotencyKey?: string },
): Promise<AgentChatMessage> {
  return request<AgentChatMessage>(`/v2/chats/${session.sessionId}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${session.ownerToken}` }, body: JSON.stringify(body),
  });
}
