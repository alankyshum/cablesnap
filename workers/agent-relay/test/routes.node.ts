// BLD agent-chat slice two: route, live-loop, and v1 compatibility coverage.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import test from "node:test";
import { once } from "node:events";
import { AGENT_ACCESS_JSON_SCHEMA, AGENT_ACCESS_SKILL } from "../../../shared/agent-access.ts";

const origin = "http://127.0.0.1:8792";
let worker: ChildProcess;

async function waitForWorker(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${origin}/`)).ok) return; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("wrangler dev did not become ready on 8792");
}

function json(body: unknown, token?: string): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) };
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
  worker = spawn("./node_modules/.bin/wrangler", ["dev", "--port", "8792", "--ip", "127.0.0.1"], {
    cwd: process.cwd(), env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "ignore",
  });
  await waitForWorker();
});

test.after(async () => {
  if (!worker || worker.exitCode !== null) return;
  worker.kill("SIGTERM");
  await Promise.race([once(worker, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  if (worker.exitCode === null) worker.kill("SIGKILL");
});

test("BLD agent-chat routes maintain one live invocation and preserve v1", async () => {
  const createdResponse = await fetch(`${origin}/v2/chats`, json({ snapshot }));
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { ownerToken: string; agentUrl: string; expiresAt: number; prompt: string };
  assert.match(created.prompt, /1\. Read the snapshot/);
  assert.match(created.prompt, /-d '\{"kind":"proposal"/);

  const ownerHeaders = { Authorization: `Bearer ${created.ownerToken}` };
  const sessionId = new URL(created.agentUrl).pathname.split("/")[3];
  const heartbeat = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0`, { headers: ownerHeaders });
  assert.equal(heartbeat.status, 200);
  const localAgentUrl = created.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  const initial = await fetch(`${localAgentUrl}&after=0&wait=1`).then((response) => response.json()) as { appActive: boolean; expiresAt: number; snapshot: unknown };
  assert.equal(initial.appActive, true);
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
  const ownerMessages = await fetch(`${origin}/v2/chats/${sessionId}/messages?after=0`, { headers: ownerHeaders }).then((response) => response.json()) as { messages: Array<{ seq: number; text: string }> };
  assert.equal(ownerMessages.messages[0].text, "Your logged Bench Press top weight is 50 kg.");
  await fetch(`${origin}/v2/chats/${sessionId}/messages`, json({ through: text.seq }, created.ownerToken));

  await fetch(`${origin}/v2/chats/${sessionId}/messages`, json({ kind: "text", text: "Approve it" }, created.ownerToken));
  const replyResponse = await fetch(`${localAgentUrl}&after=0&wait=1`);
  const replyBytes = await replyResponse.clone().text();
  const reply = await replyResponse.json() as { messages: Array<{ text: string }> };
  assert.ok(Buffer.byteLength(replyBytes) < 60 * 1024);
  const compactPollText = await fetch(`${localAgentUrl}&after=2&wait=0`).then((response) => response.text());
  assert.ok(Buffer.byteLength(compactPollText) < 1024);
  assert.equal("snapshot" in JSON.parse(compactPollText), false);
  assert.equal(reply.messages[0].text, "Approve it");
  const renewed = await fetch(`${origin}/v2/chats/${sessionId}/renew`, json({ snapshot }, created.ownerToken));
  assert.equal(renewed.status, 200);

  assert.equal(await fetch(`${origin}/v1/skill.md`).then((response) => response.text()), AGENT_ACCESS_SKILL);
  assert.deepEqual(await fetch(`${origin}/v1/schema.json`).then((response) => response.json()), AGENT_ACCESS_JSON_SCHEMA);
  const v1CreatedResponse = await fetch(`${origin}/v1/sessions`, json({ snapshot: v1Snapshot }));
  const v1 = await v1CreatedResponse.json() as { agentUrl: string; proposalUrl: string; agentToken: string };
  const localV1SnapshotUrl = v1.agentUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  const localV1ProposalUrl = v1.proposalUrl.replace("https://cablesnap-agent-relay.alankyshum.workers.dev", origin);
  assert.deepEqual(await fetch(localV1SnapshotUrl).then((response) => response.json()), v1Snapshot);
  const proposal = { schemaVersion: "1", kind: "template-proposal", template: { name: "Origin v1 compatible", exercises: [{ exerciseId: "exercise-1", targetSets: 3, targetReps: "8-10", restSeconds: 90 }] } };
  assert.equal((await fetch(localV1ProposalUrl, json(proposal, v1.agentToken))).status, 201);
});
