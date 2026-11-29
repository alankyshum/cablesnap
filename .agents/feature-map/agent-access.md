---
id: agent-access
title: Agent access
aliases: ["Agent access", "Agent tab", "agent chat", "AI agent", "AI coach", "ChatGPT", "Claude", "Codex", "copy prompt", "workout snapshot", "proposal", "approve template", "chat history"]
routes: ["/agent", "/settings/agent-access"]
paths: ["app/(tabs)/agent.tsx", "app/settings/agent-access.tsx", "components/agent-access/**", "hooks/useAgentAccess.ts", "hooks/useAgentChat.ts", "lib/agent-access-*.ts", "lib/agent-chat-credentials.ts", "lib/db/agent-access.ts", "lib/db/agent-chat.ts", "shared/agent-access.ts", "shared/agent-chat-compact.ts", "workers/agent-relay/**"]
---
# Agent access

Two-way chat with the user's own HTTP-capable AI agent through a private relay. The agent reads a 90-day workout snapshot, replies, and may propose templates; only the user can import them.

## Sub-features
- Copy prompt (starts a chat) / Copy prompt again; local chat history picker with **New chat**.
- Snapshot: sessions/sets, templates, exercise library, max-weight records; no nutrition.
- Text replies both ways. Proposal cards offer Approve/Reject and send the outcome back as an event.
- 24-hour expiry; opening/refocusing renews the same URL with a fresh snapshot (throttled to 30s). Expired chats show **Renew**; connection errors show **Retry**.

## How to get to it (user POV)
- Tap **Agent** in the floating tab bar, then **Copy prompt** and paste it into the agent app.
- The reply box is usable immediately after the prompt is copied; text waits for the agent to read. The relay marks the agent connected only while it has read in the last 60 seconds; stale reads show an idle status with resume guidance.
- `/settings/agent-access` only redirects to `/agent`.

## Code entry points
- `app/(tabs)/agent.tsx` + `components/agent-access/ProposalCard.tsx` — chat UI.
- `hooks/useAgentChat.ts` — create/renew, polling, presence, send, proposal outcomes.
- `lib/agent-access-snapshot.ts` + `shared/agent-chat-compact.ts` — snapshot build/compaction.
- `shared/agent-access.ts` — schema, validators, agent instructions.
- `workers/agent-relay/` — Cloudflare Worker/Durable Objects; `/v2/chats`, prompt and trimming in `chat-envelope.ts`.
- `lib/db/agent-chat.ts` (history), `lib/db/agent-access.ts` (approved import).
- Legacy, not used by the UI: `/v1/sessions`, `useAgentAccess.ts`, `agent-access-session-store.ts`, paste-back parser `agent-access-proposal.ts`.

## Gotchas
- Owner polling runs only while the tab is focused and app active. Blur/leaving and backgrounding stop the app's request; a leave clears direct presence without shortening the server's 10-minute last-seen polling window.
- `appActive` (15s window) and `keepPolling` differ: the former describes direct app presence, while the latter remains true for up to 10 minutes after it was last seen and never past expiry.
- Snapshot must pass the 2 MB check before compaction; context reads trim oldest sessions toward 60 KB and paginate unacked messages with `nextAfter`. Polls omit the snapshot unless `context=1`.
- Approval and template import use the proposal's stable marker, so retries do not duplicate a template. Unknown/deleted exercise IDs are blocked.

## Security boundaries
- Separate 256-bit owner/agent capabilities; relay stores hashes and compares in constant time. The single chat URL carries the agent token; Worker logging is disabled, but agent/proxy history may retain it.
- Owner tokens: SecureStore per chat (memory only on web). Prompt and agent URL persist in SQLite; chats are not in JSON backups.
- Expiry deletes relay snapshot/messages but keeps capability hashes for renewal, so the old URL becomes live again. No revoke/delete UI.
- Chat text is 1–4000 characters; body sizes and per-IP creation are limited. `/v2` also enforces per-role message count, cumulative byte and proposal caps; excess requests return 429.
- No template is written before **Approve**.
