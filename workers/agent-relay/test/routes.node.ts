// BLD-978: covers AC1–AC5 relay limits, pagination, polling, retention, and v1 compatibility.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import test from "node:test";
import { once } from "node:events";
import { AGENT_ACCESS_JSON_SCHEMA, AGENT_ACCESS_SKILL } from "../../../shared/agent-access.ts";

const origin = "http://127.0.0.1:8792";
const shortOrigin = "http://127.0.0.1:8793";
const cappedOrigin = "http://127.0.0.1:8794";
let worker: ChildProcess;
let shortWorker: ChildProcess;
let cappedWorker: ChildProcess;

async function waitForWorker(base = origin): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${base}/`)).ok) return; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("wrangler dev did not become ready on 8792");
}

function json(body: unknown, token?: string): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) };
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("SSE ended before an event");
    text += decoder.decode(chunk.value, { stream: true });
  }
  return JSON.parse(text.slice(text.indexOf("data: ") + 6, text.indexOf("\n\n")));
}

const snapshot = {
  schemaVersion: "1", generatedAt: "2026-11-28T00:00:00.000Z",
  range: { from: "2026-08-30T00:00:00.000Z", to: "2026-11-28T00:00:00.000Z", days: 90 },
  scope: { sessions: true, templates: true, exerciseLibrary: true, personalRecords: true },
  sessions: [["2026-11-27T00:00:00.000Z", "Push A", 3600, "", [[0, 1, 50, 8, "normal", "kg", 1, "2026-11-27T00:00:00.000Z"]]]],
  templates: [], exerciseLibrary: [["exercise-1", "Bench Press"]], personalRecords: [[0, 50]],
};
const v1Snapshot = {
  ...snapshot,
  sessions: [{ id: "origin-session", name: "Push A", started_at: Date.UTC(2026, 10, 27), duration_seconds: 3600, notes: "Origin main shape", sets: [{ id: "origin-set", exercise_id: "exercise-1", set_number: 1, weight: 50, reps: 8, completed: 1, rpe: 8 }] }],
  templates: [{ id: "origin-template", name: "Origin Template", exercises: [{ id: "origin-row", exercise_id: "exercise-1", target_sets: 3, target_reps: "8-10", rest_seconds: 90 }] }],
  exerciseLibrary: [{ id: "exercise-1", name: "Bench Press", category: "chest", primaryMuscles: "chest", secondaryMuscles: "triceps", equipment: "barbell", instructions: "Press", difficulty: "intermediate" }],
  personalRecords: [{ exerciseId: "exercise-1", exerciseName: "Bench Press", maxWeight: 50 }],
};

test.before(async () => {
  worker = spawn("./node_modules/.bin/wrangler", ["dev", "--port", "8792", "--ip", "127.0.0.1", "--inspector-port", "9329", "--persist-to", ".wrangler-test-main", "--var", "AGENT_POLL_WINDOW_MS:20000"], {
    cwd: process.cwd(), env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "ignore",
  });
  shortWorker = spawn("./node_modules/.bin/wrangler", ["dev", "--port", "8793", "--ip", "127.0.0.1", "--inspector-port", "9330", "--persist-to", ".wrangler-test-short", "--var", "CHAT_TTL_SECONDS:2"], {
    cwd: process.cwd(), env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "ignore",
  });
  cappedWorker = spawn("./node_modules/.bin/wrangler", ["dev", "--port", "8794", "--ip", "127.0.0.1", "--inspector-port", "9331", "--persist-to", ".wrangler-test-capped", "--var", "CHAT_TTL_SECONDS:2", "--var", "SESSION_AUTH_RETENTION_SECONDS:1", "--var", "CHAT_MAX_MESSAGES_PER_ROLE:2", "--var", "CHAT_MAX_MESSAGE_BYTES_PER_ROLE:1200", "--var", "CHAT_MAX_PROPOSALS_PER_ROLE:1"], {
    cwd: process.cwd(), env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "ignore",
  });
  await Promise.all([waitForWorker(), waitForWorker(shortOrigin), waitForWorker(cappedOrigin)]);
});

test.after(async () => {
  for (const process of [worker, shortWorker, cappedWorker]) {
    if (!process || process.exitCode !== null) continue;
    process.kill("SIGTERM");
    await Promise.race([once(process, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    if (process.exitCode === null) process.kill("SIGKILL");
  }
});

test("BLD-978 AC1 v2 enforces per-role message, byte, and proposal caps with 429", async () => {
  const created = await fetch(`${cappedOrigin}/v2/chats`, json({ snapshot })).then((response) => response.json()) as { sessionId: string; ownerToken: string; agentUrl: string };
  const localAgentUrl = created.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", cappedOrigin);
  const proposal = { schemaVersion: "1", kind: "template-proposal", template: { name: "Cap test", exercises: [{ exerciseId: "exercise-1", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] } };
  assert.equal((await fetch(localAgentUrl, json({ kind: "proposal", text: "First", proposal }))).status, 201);
  assert.equal((await fetch(localAgentUrl, json({ kind: "proposal", text: "Second", proposal }))).status, 429, "proposal count is capped independently of message count");
  assert.equal((await fetch(localAgentUrl, json({ kind: "text", text: "x".repeat(900) }))).status, 201);
  const limit = await fetch(localAgentUrl, json({ kind: "text", text: "x".repeat(300) }));
  assert.equal(limit.status, 429);
  assert.match(await limit.text(), /byte limit exceeded/);

  assert.equal((await fetch(`${cappedOrigin}/v2/chats/${created.sessionId}/messages`, json({ kind: "text", text: "owner one" }, created.ownerToken))).status, 201);
  assert.equal((await fetch(`${cappedOrigin}/v2/chats/${created.sessionId}/messages`, json({ kind: "text", text: "owner two" }, created.ownerToken))).status, 201);
  const userLimit = await fetch(`${cappedOrigin}/v2/chats/${created.sessionId}/messages`, json({ kind: "text", text: "owner three" }, created.ownerToken));
  assert.equal(userLimit.status, 429);
});

test("BLD-978 AC4 renewable auth is deleted after the configured post-expiry retention", async () => {
  const created = await fetch(`${cappedOrigin}/v2/chats`, json({ snapshot })).then((response) => response.json()) as { sessionId: string; ownerToken: string };
  await new Promise((resolve) => setTimeout(resolve, 3_300));
  const renewed = await fetch(`${cappedOrigin}/v2/chats/${created.sessionId}/renew`, json({ snapshot }, created.ownerToken));
  assert.equal(renewed.status, 401);
  assert.match(await renewed.text(), /invalid token/);
});

test("BLD agent-chat renew recreates an expired relay session with the same capabilities", async () => {
  const createdResponse = await fetch(`${shortOrigin}/v2/chats`, json({ snapshot }));
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { sessionId: string; ownerToken: string; agentUrl: string };
  const localAgentUrl = created.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", shortOrigin);
  await new Promise((resolve) => setTimeout(resolve, 2_200));
  const ownerHeaders = { Authorization: `Bearer ${created.ownerToken}` };
  assert.equal((await fetch(`${shortOrigin}/v2/chats/${created.sessionId}/messages?after=0`, { headers: ownerHeaders })).status, 410);
  assert.equal((await fetch(`${localAgentUrl}&after=0&wait=0`)).status, 410);
  assert.equal((await fetch(`${shortOrigin}/v2/chats/${created.sessionId}/renew`, json({ snapshot }, "wrong-owner"))).status, 401);
  const renewed = await fetch(`${shortOrigin}/v2/chats/${created.sessionId}/renew`, json({ snapshot }, created.ownerToken));
  assert.equal(renewed.status, 200);
  assert.equal((await fetch(`${shortOrigin}/v2/chats/${created.sessionId}/messages?after=0`, { headers: ownerHeaders })).status, 200);
  assert.equal((await fetch(`${localAgentUrl}&after=0&wait=0`)).status, 200);
  assert.equal(localAgentUrl, created.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", shortOrigin));
});

test("BLD agent-chat routes maintain one live invocation and preserve v1", async () => {
  const createdResponse = await fetch(`${origin}/v2/chats`, json({ snapshot }));
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { ownerToken: string; agentUrl: string; expiresAt: number; prompt: string };
  assert.match(created.prompt, /context=1/);
  assert.match(created.prompt, /keepPolling|pollUntil/);
  assert.match(created.prompt, /-d '\{"kind":"proposal"/);
  assert.match(created.prompt, /immediately after your first read/i);
  assert.match(created.prompt, /session count and date range/i);
  assert.match(created.prompt, /ask what the user wants help with/i);
  assert.match(created.prompt, /template proposal only when useful or asked/i);

  const ownerHeaders = { Authorization: `Bearer ${created.ownerToken}` };
  const sessionId = new URL(created.agentUrl).pathname.split("/")[3];
  const heartbeat = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0`, { headers: ownerHeaders });
  assert.equal(heartbeat.status, 200);
  const localAgentUrl = created.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  const initial = await fetch(`${localAgentUrl}&after=0&context=1&wait=1`).then((response) => response.json()) as { appActive: boolean; expiresAt: number; snapshot: unknown; nextAfter: number; snapshotVersion: number; keepPolling: boolean; pollUntil: number };
  assert.equal(initial.appActive, true);
  assert.equal(initial.nextAfter, 0);
  assert.equal(initial.snapshotVersion, 0);
  assert.equal(initial.keepPolling, true);
  assert.ok(initial.pollUntil <= initial.expiresAt);
  const readState = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0`, { headers: ownerHeaders }).then((response) => response.json()) as { agentReadAt: number | null; messages: unknown[] };
  assert.ok(readState.agentReadAt && readState.agentReadAt <= Date.now());
  assert.equal(readState.messages.length, 0, "agent read is visible before the first agent message");
  const repeated = await fetch(`${localAgentUrl}&after=0&wait=0`).then((response) => response.text());
  assert.equal("snapshot" in JSON.parse(repeated), false);
  const quietPollStarted = Date.now();
  const quietPoll = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0&wait=1`, { headers: ownerHeaders });
  assert.equal(quietPoll.status, 200);
  assert.ok(Date.now() - quietPollStarted >= 800, "an unchanged agentReadAt must not end an owner long poll early");
  const sse = await fetch(`${localAgentUrl}&stream=1&after=0`);
  assert.equal(sse.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = sse.body!.getReader();
  const firstEvent = new TextDecoder().decode((await reader.read()).value);
  assert.match(firstEvent, /^data: /);
  await reader.cancel();
  assert.equal(initial.expiresAt, created.expiresAt);
  assert.deepEqual(initial.snapshot, snapshot);

  const textResponse = await fetch(localAgentUrl, json({ kind: "text", text: "Your logged Bench Press top weight is 50 kg." }));
  assert.equal(textResponse.status, 201);
  const text = await textResponse.json() as { seq: number };
  const ownerMessages = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0`, { headers: ownerHeaders }).then((response) => response.json()) as { agentReadAt: number | null; messages: Array<{ seq: number; text: string }> };
  assert.ok(ownerMessages.agentReadAt && ownerMessages.agentReadAt <= Date.now(), "owner poll exposes the server-recorded agent read time");
  assert.equal(ownerMessages.messages[0].text, "Your logged Bench Press top weight is 50 kg.");
  await fetch(`${origin}/v2/chats/${sessionId}/messages`, json({ through: text.seq }, created.ownerToken));

  const userReply = await fetch(`${origin}/v2/chats/${sessionId}/messages`, json({ kind: "text", text: "Approve it" }, created.ownerToken)).then((response) => response.json()) as { seq: number; nextAfter: number };
  const approval = await fetch(`${origin}/v2/chats/${sessionId}/messages`, json({ kind: "event", text: "Approved" }, created.ownerToken)).then((response) => response.json()) as { seq: number; nextAfter: number };
  assert.equal(userReply.seq, 1);
  assert.equal(approval.seq, 2);
  const postAfterAgent = await fetch(localAgentUrl, json({ kind: "text", text: "Noted" })).then((response) => response.json()) as { seq: number; nextAfter: number };
  assert.equal(postAfterAgent.seq, 2, "role-specific cursors remain monotonic after acknowledgement deletes rows");
  assert.equal(postAfterAgent.nextAfter, approval.seq, "agent POST cursor must cover all user messages without advancing on agent seq");
  const replyResponse = await fetch(`${localAgentUrl}&after=${initial.nextAfter}&wait=1`);
  const replyBytes = await replyResponse.clone().text();
  const reply = await replyResponse.json() as { messages: Array<{ text: string }> };
  assert.ok(Buffer.byteLength(replyBytes) < 60 * 1024);
  const compactPollText = await fetch(`${localAgentUrl}&after=${approval.seq}&wait=0`).then((response) => response.text());
  assert.ok(Buffer.byteLength(compactPollText) < 1024);
  assert.equal("snapshot" in JSON.parse(compactPollText), false);
  assert.deepEqual(reply.messages.map((message) => message.text), ["Approve it", "Approved"]);
  const dedupeStream = await fetch(`${localAgentUrl}&stream=1&after=0`);
  const dedupeReader = dedupeStream.body!.getReader();
  const firstDedupe = await readEvent(dedupeReader) as { messages: unknown[] };
  assert.equal(firstDedupe.messages.length, 2);
  const secondDedupe = await readEvent(dedupeReader) as { messages: unknown[] };
  assert.equal(secondDedupe.messages.length, 0, "SSE advances its cursor instead of resending unacked messages");
  await dedupeReader.cancel();
  const renewed = await fetch(`${origin}/v2/chats/${sessionId}/renew`, json({ snapshot: { ...snapshot, generatedAt: "2026-11-28T01:00:00.000Z" } }, created.ownerToken));
  assert.equal(renewed.status, 200);
  const unchanged = await fetch(`${localAgentUrl}&after=${approval.seq}&wait=0`).then((response) => response.json()) as { snapshotVersion: number };
  assert.equal(unchanged.snapshotVersion, 0, "freshness metadata alone must keep the version and avoid agent re-download");
  const changedSnapshot = { ...snapshot, sessions: [...snapshot.sessions, snapshot.sessions[0]] };
  assert.equal((await fetch(`${origin}/v2/chats/${sessionId}/renew`, json({ snapshot: changedSnapshot }, created.ownerToken))).status, 200);
  const refreshed = await fetch(`${localAgentUrl}&after=${approval.seq}&wait=0`).then((response) => response.json()) as { snapshotVersion: number };
  assert.equal(refreshed.snapshotVersion, 1);
  const leaveStartedAt = Date.now();
  assert.equal((await fetch(`${origin}/v2/chats/${sessionId}/presence`, { method: "DELETE", headers: ownerHeaders })).status, 204);
  const left = await fetch(`${localAgentUrl}&after=${approval.seq}&wait=0`).then((response) => response.json()) as { appActive: boolean; keepPolling: boolean; pollUntil: number };
  assert.equal(left.appActive, false, "leaving clears direct app presence immediately");
  assert.equal(left.keepPolling, true, "leaving does not shorten the last-seen polling window");
  assert.ok(left.pollUntil > leaveStartedAt && left.pollUntil <= leaveStartedAt + 20_100);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, left.pollUntil - Date.now() + 20)));
  const expiredWindow = await fetch(`${localAgentUrl}&after=${approval.seq}&wait=0`).then((response) => response.json()) as { keepPolling: boolean };
  assert.equal(expiredWindow.keepPolling, false, "agent polling ends only after the last-seen window");

  assert.equal(await fetch(`${origin}/v1/skill.md`).then((response) => response.text()), AGENT_ACCESS_SKILL);
  assert.equal(await fetch(`${origin}/v1/schema.json`).then((response) => response.text()), JSON.stringify(AGENT_ACCESS_JSON_SCHEMA));
  const v1CreatedResponse = await fetch(`${origin}/v1/sessions`, json({ snapshot: v1Snapshot }));
  const v1 = await v1CreatedResponse.json() as { agentUrl: string; proposalUrl: string; agentToken: string };
  const localV1SnapshotUrl = v1.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  const localV1ProposalUrl = v1.proposalUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  assert.equal(await fetch(localV1SnapshotUrl).then((response) => response.text()), JSON.stringify(v1Snapshot));
  const proposal = { schemaVersion: "1", kind: "template-proposal", template: { name: "Origin v1 compatible", exercises: [{ exerciseId: "exercise-1", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] } };
  assert.equal((await fetch(localV1ProposalUrl, json(proposal, v1.agentToken))).status, 201);
});
