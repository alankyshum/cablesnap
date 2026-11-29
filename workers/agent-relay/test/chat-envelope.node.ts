// BLD-978: covers AC2 bounded envelopes and paginated message continuation.
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_CHAT_SKILL, type AgentSnapshot } from "../../../shared/agent-access.ts";
import { compactAgentChatSnapshot } from "../../../shared/agent-chat-compact.ts";
import { MAX_CHAT_PAYLOAD_BYTES, compactChatEnvelope, createChatPrompt } from "../src/chat-envelope.ts";

function realisticSnapshot(sessionCount = 32): AgentSnapshot {
  const started = Date.UTC(2026, 10, 1);
  const exerciseLibrary = Array.from({ length: 145 }, (_, index) => ({
    id: `exercise-${String(index).padStart(3, "0")}-realistic-uuid`,
    name: `CableSnap Exercise ${String(index).padStart(3, "0")}`,
  }));
  const sessions = Array.from({ length: sessionCount }, (_, sessionIndex) => ({
    id: `session-${sessionIndex}-uuid`, name: `Strength session ${sessionIndex}`,
    started_at: started - sessionIndex * 86_400_000, duration_seconds: 3600 + sessionIndex,
    notes: sessionIndex % 7 === 0 ? "Progressed the final working set." : "",
    sets: Array.from({ length: 25 }, (_, setIndex) => ({
      exercise_id: exerciseLibrary[setIndex % 5].id,
      set_number: Math.floor(setIndex / 5) + 1,
      weight: 40 + sessionIndex / 10 + setIndex,
      reps: 8 + setIndex % 3,
      set_type: setIndex === 0 ? "warmup" : "normal",
      stack_unit_at_log: sessionIndex % 2 ? "lb" : "kg",
      completed: 1,
    })),
  }));
  return {
    schemaVersion: "1", generatedAt: new Date(started).toISOString(),
    range: { from: "2026-08-01T00:00:00.000Z", to: new Date(started).toISOString(), days: 92 },
    scope: { sessions: true, templates: true, exerciseLibrary: true, personalRecords: true }, sessions,
    templates: Array.from({ length: 21 }, (_, index) => ({ id: `template-${index}`, name: `Template ${index}`, exercises: Array.from({ length: 5 }, (_, position) => ({ exercise_id: exerciseLibrary[position].id, target_sets: 3, target_reps: "8-10", rest_seconds: 90 })) })),
    exerciseLibrary,
    personalRecords: Array.from({ length: 10 }, (_, index) => ({ exerciseId: exerciseLibrary[index].id, maxWeight: 100 + index })),
  };
}

function envelope(snapshot: AgentSnapshot) {
  return compactChatEnvelope({ snapshot, messages: [], expiresAt: Date.now() + 86_400_000, appActive: true, keepPolling: true, pollUntil: Date.now() + 600_000, snapshotVersion: 0, nextAfter: 0 });
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

test("BLD agent-chat AC1 realistic 32x5x5 payload keeps complete set facts below 60 KB", () => {
  const compact = compactAgentChatSnapshot(realisticSnapshot(), "kg");
  const payload = envelope(compact);
  assert.ok(bytes(payload) < MAX_CHAT_PAYLOAD_BYTES);
  assert.equal("historyTrimmed" in payload, false);
  const firstSet = (compact.sessions[0] as unknown[])[4] as unknown[][];
  assert.deepEqual(firstSet[0].slice(2, 8), [40, 8, "warmup", "kg", 1, Date.UTC(2026, 10, 1)]);
  assert.deepEqual(firstSet[5].slice(2, 8), [45, 10, "normal", "kg", 1, Date.UTC(2026, 10, 1)]);
});

test("BLD agent-chat AC1 3x history trims oldest sessions and announces it without 413", () => {
  const compact = compactAgentChatSnapshot(realisticSnapshot(96), "kg");
  const payload = envelope(compact);
  assert.ok(bytes(payload) <= MAX_CHAT_PAYLOAD_BYTES);
  const trimmed = payload.historyTrimmed as { omittedSessions: number; retainedSessions: number };
  assert.ok(trimmed.omittedSessions > 0);
  assert.equal((payload.snapshot as AgentSnapshot).sessions.length, trimmed.retainedSessions);
});

test("BLD-978 AC2 paginates unacked messages without advancing past the retained page", () => {
  const compact = compactAgentChatSnapshot(realisticSnapshot(), "kg");
  const messages = Array.from({ length: 4 }, (_, index) => ({ seq: index + 1, text: "x".repeat(18_000) }));
  const payload = compactChatEnvelope({
    snapshot: compact, messages, expiresAt: Date.now() + 86_400_000, appActive: true,
    keepPolling: true, pollUntil: Date.now() + 600_000, snapshotVersion: 0, nextAfter: 4,
  });
  assert.ok(bytes(payload) <= MAX_CHAT_PAYLOAD_BYTES);
  const retained = payload.messages as Array<{ seq: number }>;
  assert.ok(retained.length > 0 && retained.length < messages.length);
  assert.equal(payload.nextAfter, retained.at(-1)?.seq);
  assert.ok((payload.messagesPaginated as { count: number }).count > 0);
});

test("BLD agent-chat prompt and skill stop rules match relay polling fields", () => {
  const prompt = createChatPrompt("https://example.invalid/v2/chat?token=secret");
  for (const instructions of [prompt, AGENT_CHAT_SKILL]) {
    assert.match(instructions, /keepPolling/);
    assert.match(instructions, /pollUntil/);
    assert.match(instructions, /expiresAt/);
    assert.doesNotMatch(instructions, /(?:when|while) appActive becomes false|while appActive is true/i);
  }
});
