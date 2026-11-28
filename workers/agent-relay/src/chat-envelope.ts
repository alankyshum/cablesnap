import { AGENT_ACCESS_JSON_SCHEMA, AGENT_CHAT_SKILL, type AgentSnapshot } from "../../../shared/agent-access.ts";

export const MAX_CHAT_PAYLOAD_BYTES = 60 * 1024;
export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
export const OWNER_ACTIVE_WINDOW_MS = 15_000;
export const DEFAULT_AGENT_POLL_WINDOW_MS = 10 * 60_000;

export function compactChatEnvelope(
  envelope: { snapshot: AgentSnapshot; messages: unknown[]; expiresAt: number; appActive: boolean; keepPolling: boolean; pollUntil: number; snapshotVersion: number; nextAfter: number },
): Record<string, unknown> {
  const base = { ...envelope, schema: AGENT_ACCESS_JSON_SCHEMA, skill: AGENT_CHAT_SKILL };
  const size = () => utf8Bytes(JSON.stringify(base));
  if (size() <= MAX_CHAT_PAYLOAD_BYTES) return base;

  const sessions = [...envelope.snapshot.sessions];
  const retained = { ...envelope.snapshot, sessions };
  const historyTrimmed = { omittedSessions: 0, retainedSessions: sessions.length, reason: "oldest sessions omitted to keep the chat payload below 60 KB" };
  const trimmed = { ...base, snapshot: retained, historyTrimmed };
  const trimmedSize = () => utf8Bytes(JSON.stringify(trimmed));
  while (sessions.length > 0 && trimmedSize() > MAX_CHAT_PAYLOAD_BYTES) {
    sessions.shift();
    historyTrimmed.omittedSessions += 1;
    historyTrimmed.retainedSessions = sessions.length;
  }
  if (trimmedSize() > MAX_CHAT_PAYLOAD_BYTES) {
    return { ...trimmed, snapshot: { ...retained, sessions: [] }, history: "Snapshot metadata was retained; all sessions were omitted to stay below 60 KB." };
  }
  return trimmed;
}

export function proposalExerciseIds(snapshot: AgentSnapshot): Set<string> {
  return new Set(snapshot.exerciseLibrary.map((item) => {
    if (Array.isArray(item)) return String(item[0] ?? "");
    return String((item as { id?: unknown }).id ?? "");
  }));
}

export function createChatPrompt(agentUrl: string): string {
  const getUrl = `${agentUrl}&after=0&context=1&wait=0`;
  return `You are helping the user in CableSnap. Keep the private URL secret. Answer the user's actual question; post a proposal only when it is useful.

1. Read the snapshot, schema, instructions, active state, and expiry:
   curl -A "CableSnapAgent/1.0" --max-time 30 '${getUrl}'

Immediately after your first read, post one short opening message. Say what you read, including the session count and date range, then ask what the user wants help with. Post a template proposal only when useful or asked; do not propose one by default.

2. Post a text reply when useful:
   curl -A "CableSnapAgent/1.0" --max-time 30 -H 'Content-Type: application/json' -d '{"kind":"text","text":"Your reply"}' '${agentUrl}'

3. Optionally post a useful template proposal (exerciseId must come from exerciseLibrary):
   curl -A "CableSnapAgent/1.0" --max-time 30 -H 'Content-Type: application/json' -d '{"kind":"proposal","text":"Short explanation","proposal":{"schemaVersion":"1","kind":"template-proposal","template":{"name":"Template name","notes":"Why this plan helps","exercises":[{"exerciseId":"id-from-exerciseLibrary","targetSets":3,"targetReps":"8-10","restSeconds":90}]}}}' '${agentUrl}'

4. While keepPolling is true and now is before pollUntil and expiresAt, poll for the user's next reply or approval event. The server keeps polling available for ten minutes after the app was last seen and ten minutes from chat creation. Poll responses omit the large snapshot unless context=1 is requested. Always replace <after> with nextAfter (or the greatest user message seq processed), never with an agent POST response seq:
   curl -A "CableSnapAgent/1.0" --max-time 30 '${agentUrl}&after=<after>&wait=25'

5. Track the last snapshotVersion you saw. If it increases, deliberately re-read the same URL with &context=1 using your existing user cursor; otherwise keep the compact poll. After processing each returned user/event message through nextAfter <seq>, acknowledge it and continue while keepPolling is true:
   curl -A "CableSnapAgent/1.0" --max-time 30 -H 'Content-Type: application/json' -d '{"kind":"ack","through":<seq>}' '${agentUrl}'

6. Stop only when keepPolling is false, now reaches pollUntil, or the chat expires. Tell the user to reopen the CableSnap Agent chat and ask you to resume; do not start a replacement chat or expose this URL.

Do not stop after the first response merely because the app is briefly backgrounded. Keep this invocation alive with bounded GETs while keepPolling is true. If HTTP is blocked, ask the user to enable “Code execution and file creation” and “Allow network egress” without claiming a menu path or trying workarounds.`;
}
