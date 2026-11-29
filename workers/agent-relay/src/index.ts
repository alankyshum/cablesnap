import { DurableObject } from "cloudflare:workers";
import {
  AGENT_ACCESS_JSON_SCHEMA,
  AGENT_ACCESS_SCHEMA_VERSION,
  AGENT_ACCESS_SKILL,
  MAX_PROPOSALS_PER_SESSION,
  MAX_PROPOSAL_BYTES,
  MAX_SNAPSHOT_BYTES,
  validateAgentSnapshot,
  validateAgentTemplateProposal,
  type AgentSnapshot,
  type AgentTemplateProposal,
} from "../../../shared/agent-access";
import { randomCapability, safeCapabilityEqual } from "./security";
import { DEFAULT_AGENT_POLL_WINDOW_MS, MAX_CHAT_PAYLOAD_BYTES, OWNER_ACTIVE_WINDOW_MS, compactChatEnvelope, createChatPrompt, paginateChatEnvelope, proposalExerciseIds, utf8Bytes } from "./chat-envelope.ts";

type StoredSession = {
  ownerHash: string;
  agentHash: string;
  expiresAt: number;
  snapshot: AgentSnapshot;
};
type StoredProposal = { id: string; submittedAt: string; proposal: AgentTemplateProposal };
type StoredChatMessage = { id: string; seq: number; role: "user" | "agent"; kind: "text" | "proposal" | "event"; text: string; createdAt: string; proposal?: AgentTemplateProposal };
type ChatEnvelope = {
  snapshot: AgentSnapshot; messages: StoredChatMessage[]; expiresAt: number; appActive: boolean;
  keepPolling: boolean; pollUntil: number; snapshotVersion: number; nextAfter: number;
};

interface Env {
  AGENT_RELAY: DurableObjectNamespace<RelaySession>;
  CREATE_LIMITER: DurableObjectNamespace<CreationLimiter>;
  SESSION_TTL_SECONDS?: string;
  CHAT_TTL_SECONDS?: string;
  AGENT_POLL_WINDOW_MS?: string;
  CREATE_RATE_LIMIT_PER_MINUTE?: string;
  CHAT_MAX_MESSAGES_PER_ROLE?: string;
  CHAT_MAX_MESSAGE_BYTES_PER_ROLE?: string;
  CHAT_MAX_PROPOSALS_PER_ROLE?: string;
  SESSION_AUTH_RETENTION_SECONDS?: string;
  WORKER_BASE_URL?: string;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

function response(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: CORS });
}

function error(message: string, status: number): Response {
  return response({ error: message }, status);
}

async function digest(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function snapshotContentHash(snapshot: AgentSnapshot): Promise<string> {
  return digest(JSON.stringify({
    schemaVersion: snapshot.schemaVersion,
    scope: snapshot.scope,
    sessions: snapshot.sessions,
    templates: snapshot.templates,
    exerciseLibrary: snapshot.exerciseLibrary,
    personalRecords: snapshot.personalRecords,
  }));
}

function bearer(request: Request): string {
  const value = request.headers.get("Authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : "";
}

function authorizedToken(request: Request, url: URL): string {
  return bearer(request) || url.searchParams.get("token") || "";
}

function numericEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

async function readJson(request: Request, maximum: number): Promise<unknown> {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maximum) throw new RequestError("request body too large", 413);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maximum) throw new RequestError("request body too large", 413);
  try {
    return JSON.parse(raw);
  } catch {
    throw new RequestError("invalid JSON", 400);
  }
}

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class RelaySession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY CHECK(id = 1), owner_hash TEXT NOT NULL, agent_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, snapshot TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, submitted_at TEXT NOT NULL, proposal TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS session_state (id INTEGER PRIMARY KEY CHECK(id = 1), state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, delivery_seq INTEGER NOT NULL DEFAULT 0, id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', text TEXT NOT NULL, created_at TEXT NOT NULL, proposal TEXT);
        CREATE TABLE IF NOT EXISTS session_auth (id INTEGER PRIMARY KEY CHECK(id = 1), owner_hash TEXT NOT NULL, agent_hash TEXT NOT NULL, retain_until INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS message_limits (role TEXT PRIMARY KEY, message_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, proposal_count INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS owner_presence (id INTEGER PRIMARY KEY CHECK(id = 1), seen_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE IF NOT EXISTS agent_reads (id INTEGER PRIMARY KEY CHECK(id = 1), read_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS event_receipts (id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS snapshot_state (id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS message_cursors (role TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
      `);
      const presenceColumns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(owner_presence)").toArray();
      if (!presenceColumns.some(({ name }) => name === "active")) {
        ctx.storage.sql.exec("ALTER TABLE owner_presence ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
      }
      const messageColumns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(messages)").toArray();
      if (!messageColumns.some(({ name }) => name === "delivery_seq")) {
        ctx.storage.sql.exec("ALTER TABLE messages ADD COLUMN delivery_seq INTEGER NOT NULL DEFAULT 0");
        ctx.storage.sql.exec("UPDATE messages SET delivery_seq = (SELECT count(*) FROM messages older WHERE older.role = messages.role AND older.seq <= messages.seq)");
      }
      const authColumns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(session_auth)").toArray();
      if (!authColumns.some(({ name }) => name === "retain_until")) {
        ctx.storage.sql.exec("ALTER TABLE session_auth ADD COLUMN retain_until INTEGER NOT NULL DEFAULT 0");
        const existingExpiry = Number(ctx.storage.sql.exec("SELECT expires_at FROM session WHERE id = 1").toArray()[0]?.expires_at ?? 0);
        if (existingExpiry > 0) ctx.storage.sql.exec("UPDATE session_auth SET retain_until = ? WHERE id = 1", this.authRetentionDeadline(existingExpiry));
      }
      for (const role of ["user", "agent"] as const) {
        ctx.storage.sql.exec("INSERT OR IGNORE INTO message_cursors (role, cursor) SELECT ?, coalesce(max(delivery_seq), 0) FROM messages WHERE role = ?", role, role);
        const hadLimits = ctx.storage.sql.exec("SELECT role FROM message_limits WHERE role = ?", role).toArray().length > 0;
        ctx.storage.sql.exec("INSERT OR IGNORE INTO message_limits VALUES (?, 0, 0, 0)", role);
        if (!hadLimits) {
          const totals = ctx.storage.sql.exec<{ count: number; bytes: number; proposals: number }>(
            "SELECT count(*) AS count, coalesce(sum(length(CAST(text AS blob)) + length(CAST(coalesce(proposal, '') AS blob))), 0) AS bytes, coalesce(sum(kind = 'proposal'), 0) AS proposals FROM messages WHERE role = ?",
            role,
          ).toArray()[0];
          ctx.storage.sql.exec("UPDATE message_limits SET message_count = ?, total_bytes = ?, proposal_count = ? WHERE role = ?", totals.count, totals.bytes, totals.proposals, role);
        }
      }
      ctx.storage.sql.exec("INSERT OR IGNORE INTO snapshot_state VALUES (1, CASE WHEN EXISTS (SELECT 1 FROM session_state WHERE id = 1 AND state = 'refreshed') THEN 1 ELSE 0 END)");
    });
  }

  async create(session: StoredSession, renewable = false): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO session VALUES (1, ?, ?, ?, ?)", session.ownerHash, session.agentHash, session.expiresAt, JSON.stringify(session.snapshot));
    this.ctx.storage.sql.exec("DELETE FROM session_auth");
    if (renewable) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO session_auth VALUES (1, ?, ?, ?)", session.ownerHash, session.agentHash, this.authRetentionDeadline(session.expiresAt));
    this.ctx.storage.sql.exec("DELETE FROM proposals");
    this.ctx.storage.sql.exec("DELETE FROM messages");
    this.ctx.storage.sql.exec("DELETE FROM event_receipts");
    this.ctx.storage.sql.exec("DELETE FROM agent_reads");
    this.ctx.storage.sql.exec("DELETE FROM session_state");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO message_cursors VALUES ('user', 0), ('agent', 0)");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO message_limits VALUES ('user', 0, 0, 0), ('agent', 0, 0, 0)");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO snapshot_state VALUES (1, 0)");
    if (renewable) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO owner_presence VALUES (1, ?, 1)", Date.now());
    else this.ctx.storage.sql.exec("DELETE FROM owner_presence");
    await this.ctx.storage.setAlarm(session.expiresAt);
  }

  async snapshot(agentHash: string): Promise<AgentSnapshot> {
    const row = this.active(agentHash, "agent");
    return JSON.parse(row.snapshot) as AgentSnapshot;
  }

  async chatEnvelope(agentHash: string, after: number, waitSeconds = 0): Promise<ChatEnvelope> {
    const deadline = Date.now() + waitSeconds * 1000;
    const pollWindowMs = numericEnv(this.env.AGENT_POLL_WINDOW_MS, DEFAULT_AGENT_POLL_WINDOW_MS, 1000, 3_600_000);
    do {
      const row = this.active(agentHash, "agent");
      this.ctx.storage.sql.exec("INSERT INTO agent_reads VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET read_at = excluded.read_at", Date.now());
      const messages = this.chatMessages("user", after);
      const presence = this.ctx.storage.sql.exec<{ seen_at: number; active: number }>("SELECT seen_at, active FROM owner_presence WHERE id = 1").toArray()[0];
      const seenAt = Number(presence?.seen_at ?? 0);
      const pollUntil = Math.min(row.expires_at, seenAt + pollWindowMs);
      const keepPolling = Date.now() < pollUntil;
      if (messages.length > 0 || waitSeconds === 0 || Date.now() >= deadline || !keepPolling) {
        return {
          snapshot: JSON.parse(row.snapshot) as AgentSnapshot, messages, expiresAt: row.expires_at,
          appActive: Number(presence?.active ?? 0) === 1 && Date.now() - seenAt <= OWNER_ACTIVE_WINDOW_MS, keepPolling, pollUntil,
          snapshotVersion: this.snapshotVersion(), nextAfter: this.chatCursor("user"),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    return this.chatEnvelope(agentHash, after, 0);
  }

  async submitChat(agentHash: string, body: { kind: "text"; text: string } | { kind: "proposal"; proposal: AgentTemplateProposal; text: string }): Promise<StoredChatMessage & { nextAfter: number }> {
    const row = this.active(agentHash, "agent");
    if (utf8Bytes(JSON.stringify({ text: body.text, ...(body.kind === "proposal" ? { proposal: body.proposal } : {}) })) > MAX_CHAT_PAYLOAD_BYTES / 2) {
      throw new RequestError("chat message is too large for a paginated response", 413);
    }
    this.assertChatLimit("agent", body.kind === "proposal", body.text, body.kind === "proposal" ? JSON.stringify(body.proposal) : "");
    if (body.kind === "proposal") {
      const snapshot = JSON.parse(row.snapshot) as AgentSnapshot;
      const library = proposalExerciseIds(snapshot);
      const missing = body.proposal.template.exercises.find(({ exerciseId }) => !library.has(exerciseId));
      if (missing) throw new RequestError(`exerciseId is not in the user's library: ${missing.exerciseId}`, 422);
    }
    const item: StoredChatMessage = {
      id: crypto.randomUUID(), seq: 0, role: "agent", kind: body.kind, text: body.text,
      createdAt: new Date().toISOString(), ...(body.kind === "proposal" ? { proposal: body.proposal } : {}),
    };
    const deliverySeq = this.chatCursor("agent") + 1;
    const cursor = this.ctx.storage.sql.exec(
      "INSERT INTO messages (delivery_seq, id, role, kind, text, created_at, proposal) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING delivery_seq",
      deliverySeq, item.id, item.role, item.kind, item.text, item.createdAt, item.proposal ? JSON.stringify(item.proposal) : null,
    ).toArray()[0];
    item.seq = Number(cursor.delivery_seq);
    this.ctx.storage.sql.exec("UPDATE message_cursors SET cursor = ? WHERE role = 'agent'", item.seq);
    this.recordChatUsage("agent", body.kind === "proposal", body.text, item.proposal ? JSON.stringify(item.proposal) : "");
    return { ...item, nextAfter: this.chatCursor("user") };
  }

  async submitUser(ownerHash: string, body: { kind: "text" | "event"; text: string; idempotencyKey?: string }): Promise<StoredChatMessage> {
    this.active(ownerHash, "owner");
    const id = body.idempotencyKey || crypto.randomUUID();
    if (body.idempotencyKey) {
      const receipt = this.ctx.storage.sql.exec<{ seq: number }>("SELECT seq FROM event_receipts WHERE id = ?", id).toArray()[0];
      if (receipt) return { id, seq: Number(receipt.seq), role: "user", kind: body.kind, text: body.text, createdAt: new Date().toISOString() };
    }
    this.assertChatLimit("user", false, body.text, "");
    const item: StoredChatMessage = { id, seq: 0, role: "user", kind: body.kind, text: body.text, createdAt: new Date().toISOString() };
    const deliverySeq = this.chatCursor("user") + 1;
    const cursor = this.ctx.storage.sql.exec(
      "INSERT INTO messages (delivery_seq, id, role, kind, text, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING delivery_seq",
      deliverySeq, item.id, item.role, item.kind, item.text, item.createdAt,
    ).toArray()[0];
    item.seq = Number(cursor.delivery_seq);
    this.ctx.storage.sql.exec("UPDATE message_cursors SET cursor = ? WHERE role = 'user'", item.seq);
    if (body.idempotencyKey) this.ctx.storage.sql.exec("INSERT INTO event_receipts (id, seq) VALUES (?, ?)", id, item.seq);
    this.recordChatUsage("user", false, body.text, "");
    return item;
  }

  async renew(ownerHash: string, snapshot: AgentSnapshot, expiresAt: number): Promise<number> {
    const incomingHash = await snapshotContentHash(snapshot);
    const stored = this.ctx.storage.sql.exec<{ snapshot: string }>("SELECT snapshot FROM session WHERE id = 1").toArray()[0];
    const storedHash = stored ? await snapshotContentHash(JSON.parse(stored.snapshot) as AgentSnapshot) : null;
    const snapshotChanged = storedHash !== incomingHash;
    // Expiry deletes payloads, not auth or monotonic cursors. Recreating the session from
    // durable owner/agent hashes preserves the URL, while cursors prevent message reuse;
    // presence is refreshed and the absent agent-read state forces a fresh read.
    this.ctx.storage.transactionSync(() => {
      const auth = this.ctx.storage.sql.exec<{ owner_hash: string; agent_hash: string; retain_until: number }>("SELECT owner_hash, agent_hash, retain_until FROM session_auth WHERE id = 1").toArray()[0];
      if (!auth || Number(auth.retain_until) <= Date.now() || !safeCapabilityEqual(ownerHash, auth.owner_hash)) throw new RequestError("invalid token", 401);
      const current = this.ctx.storage.sql.exec<{ snapshot: string }>("SELECT snapshot FROM session WHERE id = 1").toArray()[0];
      const changedDuringAwait = current?.snapshot !== stored?.snapshot;
      this.ctx.storage.sql.exec(
        "INSERT INTO session (id, owner_hash, agent_hash, expires_at, snapshot) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_hash = excluded.owner_hash, agent_hash = excluded.agent_hash, expires_at = excluded.expires_at, snapshot = excluded.snapshot",
        auth.owner_hash, auth.agent_hash, expiresAt, JSON.stringify(snapshot),
      );
      this.ctx.storage.sql.exec("UPDATE session_auth SET retain_until = ? WHERE id = 1", this.authRetentionDeadline(expiresAt));
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO session_state VALUES (1, 'refreshed')");
      if (snapshotChanged || changedDuringAwait) {
        this.ctx.storage.sql.exec("INSERT INTO snapshot_state VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET version = version + 1");
        this.ctx.storage.sql.exec("DELETE FROM proposals");
      }
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO owner_presence VALUES (1, ?, 1)", Date.now());
    });
    await this.ctx.storage.setAlarm(expiresAt);
    return expiresAt;
  }

  async pollMessages(ownerHash: string, after: number, waitSeconds = 0): Promise<{ expiresAt: number; agentReadAt: number | null; messages: StoredChatMessage[] }> {
    this.active(ownerHash, "owner");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO owner_presence VALUES (1, ?, 1)", Date.now());
    const deadline = Date.now() + waitSeconds * 1000;
    const observedAgentReadAt = this.agentReadAt();
    do {
      const row = this.active(ownerHash, "owner");
      const messages = this.chatMessages("agent", after);
      const agentReadAt = this.agentReadAt();
      if (messages.length > 0 || agentReadAt !== observedAgentReadAt || waitSeconds === 0 || Date.now() >= deadline) return { expiresAt: row.expires_at, agentReadAt, messages };
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    const row = this.active(ownerHash, "owner");
    return { expiresAt: row.expires_at, agentReadAt: this.agentReadAt(), messages: this.chatMessages("agent", after) };
  }

  async acknowledgeMessages(tokenHash: string, role: "owner" | "agent", through: number): Promise<number> {
    this.active(tokenHash, role);
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE role = ? AND delivery_seq <= ?", role === "owner" ? "agent" : "user", through);
    return this.chatCursor(role === "owner" ? "agent" : "user");
  }

  async leave(ownerHash: string): Promise<void> {
    this.active(ownerHash, "owner");
    this.ctx.storage.sql.exec("UPDATE owner_presence SET active = 0 WHERE id = 1");
  }

  private assertChatLimit(role: "user" | "agent", proposal: boolean, text: string, proposalJson: string): void {
    const usage = this.ctx.storage.sql.exec<{ message_count: number; total_bytes: number; proposal_count: number }>(
      "SELECT message_count, total_bytes, proposal_count FROM message_limits WHERE role = ?", role,
    ).toArray()[0] ?? { message_count: 0, total_bytes: 0, proposal_count: 0 };
    const messageLimit = numericEnv(this.env.CHAT_MAX_MESSAGES_PER_ROLE, 200, 1, 10_000);
    const byteLimit = numericEnv(this.env.CHAT_MAX_MESSAGE_BYTES_PER_ROLE, 512 * 1024, 1024, 10 * 1024 * 1024);
    const proposalLimit = numericEnv(this.env.CHAT_MAX_PROPOSALS_PER_ROLE, MAX_PROPOSALS_PER_SESSION, 1, 100);
    const nextBytes = utf8Bytes(text) + utf8Bytes(proposalJson);
    if (Number(usage.total_bytes) + nextBytes > byteLimit) throw new RequestError(`${role} message byte limit exceeded (${byteLimit} bytes per chat)`, 429);
    if (Number(usage.message_count) >= messageLimit) throw new RequestError(`${role} message limit exceeded (${messageLimit} per chat)`, 429);
    if (proposal && Number(usage.proposal_count) >= proposalLimit) throw new RequestError(`proposal limit exceeded (${proposalLimit} per chat)`, 429);
  }

  private recordChatUsage(role: "user" | "agent", proposal: boolean, text: string, proposalJson: string): void {
    this.ctx.storage.sql.exec(
      "UPDATE message_limits SET message_count = message_count + 1, total_bytes = total_bytes + ?, proposal_count = proposal_count + ? WHERE role = ?",
      utf8Bytes(text) + utf8Bytes(proposalJson), proposal ? 1 : 0, role,
    );
  }

  private authRetentionDeadline(expiresAt: number): number {
    return expiresAt + numericEnv(this.env.SESSION_AUTH_RETENTION_SECONDS, 30 * 24 * 60 * 60, 1, 366 * 24 * 60 * 60) * 1000;
  }

  private agentReadAt(): number | null {
    const row = this.ctx.storage.sql.exec<{ read_at: number }>("SELECT read_at FROM agent_reads WHERE id = 1").toArray()[0];
    return row ? Number(row.read_at) : null;
  }

  private chatCursor(role: "user" | "agent"): number {
    return Number(this.ctx.storage.sql.exec("SELECT cursor FROM message_cursors WHERE role = ?", role).toArray()[0]?.cursor ?? 0);
  }

  private snapshotVersion(): number {
    return Number(this.ctx.storage.sql.exec<{ version: number }>("SELECT version FROM snapshot_state WHERE id = 1").toArray()[0]?.version ?? 0);
  }

  private chatMessages(role: "user" | "agent", after: number): StoredChatMessage[] {
    return this.ctx.storage.sql.exec<{ id: string; delivery_seq: number; kind: "text" | "proposal" | "event"; text: string; created_at: string; proposal: string | null }>(
      "SELECT id, delivery_seq, kind, text, created_at, proposal FROM messages WHERE role = ? AND delivery_seq > ? ORDER BY delivery_seq ASC",
      role,
      after,
    ).toArray().map((entry) => ({
      id: entry.id, seq: entry.delivery_seq, role, kind: entry.kind, text: entry.text, createdAt: entry.created_at,
      ...(entry.proposal ? { proposal: JSON.parse(entry.proposal) as AgentTemplateProposal } : {}),
    }));
  }

  async submit(agentHash: string, proposal: AgentTemplateProposal): Promise<StoredProposal> {
    this.active(agentHash, "agent");
    const count = Number(this.ctx.storage.sql.exec("SELECT count(*) AS count FROM proposals").toArray()[0]?.count ?? 0);
    if (count >= MAX_PROPOSALS_PER_SESSION) throw new RequestError("proposal limit exceeded", 429);
    const item = { id: crypto.randomUUID(), submittedAt: new Date().toISOString(), proposal };
    this.ctx.storage.sql.exec("INSERT INTO proposals VALUES (?, ?, ?)", item.id, item.submittedAt, JSON.stringify(proposal));
    return item;
  }

  async poll(ownerHash: string): Promise<{ expiresAt: number; proposals: StoredProposal[] }> {
    const row = this.active(ownerHash, "owner");
    const proposals = this.ctx.storage.sql.exec<{ id: string; submitted_at: string; proposal: string }>(
      "SELECT id, submitted_at, proposal FROM proposals ORDER BY submitted_at ASC",
    ).toArray().map((entry) => ({ id: entry.id, submittedAt: entry.submitted_at, proposal: JSON.parse(entry.proposal) as AgentTemplateProposal }));
    return { expiresAt: row.expires_at, proposals };
  }

  async revoke(ownerHash: string): Promise<void> {
    this.active(ownerHash, "owner");
    this.ctx.storage.sql.exec("DELETE FROM session_auth");
    this.deletePayloads("revoked");
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    this.deletePayloads("expired");
    const auth = this.ctx.storage.sql.exec<{ retain_until: number }>("SELECT retain_until FROM session_auth WHERE id = 1").toArray()[0];
    if (!auth) return;
    if (Number(auth.retain_until) > Date.now()) {
      await this.ctx.storage.setAlarm(Number(auth.retain_until));
      return;
    }
    for (const table of ["session_auth", "message_limits", "message_cursors", "snapshot_state", "session_state"]) {
      this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    }
  }

  private deletePayloads(state: "expired" | "revoked"): void {
    this.ctx.storage.sql.exec("DELETE FROM proposals");
    this.ctx.storage.sql.exec("DELETE FROM messages");
    this.ctx.storage.sql.exec("DELETE FROM event_receipts");
    this.ctx.storage.sql.exec("DELETE FROM owner_presence");
    this.ctx.storage.sql.exec("DELETE FROM agent_reads");
    this.ctx.storage.sql.exec("DELETE FROM session");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO session_state VALUES (1, ?)", state);
  }

  private active(tokenHash: string, role: "owner" | "agent"): { expires_at: number; snapshot: string } {
    const row = this.ctx.storage.sql.exec<{ owner_hash: string; agent_hash: string; expires_at: number; snapshot: string }>(
      "SELECT owner_hash, agent_hash, expires_at, snapshot FROM session WHERE id = 1",
    ).toArray()[0];
    if (!row) {
      const state = this.ctx.storage.sql.exec<{ state: string }>(
        "SELECT state FROM session_state WHERE id = 1",
      ).toArray()[0]?.state;
      throw new RequestError(state === "expired" ? "session expired" : "session revoked or not found", state === "expired" ? 410 : 401);
    }
    if (row.expires_at <= Date.now()) {
      this.deletePayloads("expired");
      throw new RequestError("session expired", 410);
    }
    const expected = role === "owner" ? row.owner_hash : row.agent_hash;
    if (!safeCapabilityEqual(tokenHash, expected)) throw new RequestError("invalid token", 401);
    return row;
  }
}

export class CreationLimiter extends DurableObject<Env> {
  async allow(limit: number): Promise<boolean> {
    const now = Date.now();
    const stored = await this.ctx.storage.get<{ count: number; resetAt: number }>("window");
    if (!stored || stored.resetAt <= now) {
      await this.ctx.storage.put("window", { count: 1, resetAt: now + 60_000 });
      await this.ctx.storage.setAlarm(now + 60_000);
      return true;
    }
    if (stored.count >= limit) return false;
    await this.ctx.storage.put("window", { count: stored.count + 1, resetAt: stored.resetAt });
    return true;
  }
  async alarm(): Promise<void> { await this.ctx.storage.deleteAll(); }
}

function publicBase(request: Request, env: Env): string {
  return (env.WORKER_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
}

async function createSession(request: Request, env: Env): Promise<Response> {
  if (bearer(request)) return error("capability tokens cannot create sessions", 401);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const limit = numericEnv(env.CREATE_RATE_LIMIT_PER_MINUTE, 10, 1, 60);
  const allowed = await env.CREATE_LIMITER.getByName(await digest(ip)).allow(limit);
  if (!allowed) return error("session creation rate limit exceeded", 429);

  const body = await readJson(request, MAX_SNAPSHOT_BYTES + 1024) as { snapshot?: unknown; ttlSeconds?: number };
  const validated = validateAgentSnapshot(body.snapshot);
  if (!validated.success) return error(validated.error, 400);
  if (new TextEncoder().encode(JSON.stringify(validated.data)).byteLength > MAX_SNAPSHOT_BYTES) return error("snapshot too large", 413);
  const configuredTtl = numericEnv(env.SESSION_TTL_SECONDS, 1800, 30, 1800);
  const ttl = Number.isInteger(body.ttlSeconds)
    ? Math.max(30, Math.min(configuredTtl, body.ttlSeconds!))
    : configuredTtl;
  const sessionId = randomCapability();
  const ownerToken = randomCapability();
  const agentToken = randomCapability();
  const expiresAt = Date.now() + ttl * 1000;
  const stub = env.AGENT_RELAY.getByName(sessionId);
  await stub.create({
    ownerHash: await digest(ownerToken),
    agentHash: await digest(agentToken),
    expiresAt,
    snapshot: validated.data,
  });
  const base = publicBase(request, env);
  const agentUrl = `${base}/v1/sessions/${sessionId}/snapshot?token=${encodeURIComponent(agentToken)}`;
  const proposalUrl = `${base}/v1/sessions/${sessionId}/proposals`;
  return response({
    sessionId,
    expiresAt,
    ownerToken,
    agentToken,
    agentUrl,
    proposalUrl,
    prompt: `Read ${base}/v1/skill.md, ${base}/v1/schema.json, and ${agentUrl}. If HTTP works, POST exactly one validated proposal to ${proposalUrl} with Authorization: Bearer ${agentToken}; otherwise return exactly one fenced JSON proposal for paste-back.`, 
  }, 201);
}

async function createChat(request: Request, env: Env): Promise<Response> {
  if (bearer(request)) return error("capability tokens cannot create chats", 401);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const limit = numericEnv(env.CREATE_RATE_LIMIT_PER_MINUTE, 10, 1, 60);
  if (!await env.CREATE_LIMITER.getByName(await digest(ip)).allow(limit)) return error("chat creation rate limit exceeded", 429);
  const body = await readJson(request, MAX_SNAPSHOT_BYTES + 1024) as { snapshot?: unknown };
  const validated = validateAgentSnapshot(body.snapshot);
  if (!validated.success) return error(validated.error, 400);
  const serialized = new TextEncoder().encode(JSON.stringify(validated.data));
  if (serialized.byteLength > MAX_SNAPSHOT_BYTES) return error("snapshot too large", 413);
  const sessionId = randomCapability();
  const ownerToken = randomCapability();
  const agentToken = randomCapability();
  const expiresAt = Date.now() + numericEnv(env.CHAT_TTL_SECONDS, 86400, 2, 86400) * 1000;
  await env.AGENT_RELAY.getByName(sessionId).create({
    ownerHash: await digest(ownerToken), agentHash: await digest(agentToken), expiresAt, snapshot: validated.data,
  }, true);
  const base = publicBase(request, env);
  const agentUrl = `${base}/v2/chats/${sessionId}?token=${encodeURIComponent(agentToken)}`;
  const prompt = createChatPrompt(agentUrl);
  return response({ sessionId, expiresAt, ownerToken, agentUrl, prompt }, 201);
}

async function postAgentChat(request: Request, stub: DurableObjectStub<RelaySession>, tokenHash: string): Promise<Response> {
  const body = await readJson(request, MAX_PROPOSAL_BYTES + 4096) as { kind?: unknown; text?: unknown; proposal?: unknown; through?: unknown };
  if (body.kind === "ack") {
    const through = Number(body.through);
    if (!Number.isInteger(through) || through < 0) return error("through must be a non-negative integer", 422);
    const nextAfter = await stub.acknowledgeMessages(tokenHash, "agent", through);
    return response({ acknowledged: true, nextAfter });
  }
  if (typeof body.text !== "string" || body.text.trim().length === 0 || body.text.length > 4000) return error("expected text of 1–4000 characters", 422);
  if (body.kind === "proposal") {
    const validated = validateAgentTemplateProposal(body.proposal);
    if (!validated.success) return error(validated.error, 422);
    return response(await stub.submitChat(tokenHash, { kind: "proposal", text: body.text.trim(), proposal: validated.data }), 201);
  }
  if (body.kind === "text") return response(await stub.submitChat(tokenHash, { kind: "text", text: body.text.trim() }), 201);
  return error("expected kind text or proposal", 422);
}

async function handleChat(request: Request, env: Env, url: URL, sessionId: string): Promise<Response> {
  const tokenHash = await digest(authorizedToken(request, url));
  const stub = env.AGENT_RELAY.getByName(sessionId);
  const after = Math.max(0, Number.parseInt(url.searchParams.get("after") || "0", 10) || 0);
  if (request.method === "GET") {
    if (url.searchParams.get("stream") === "1") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let cursor = after;
          let current = await stub.chatEnvelope(tokenHash, cursor, 0) as unknown as ChatEnvelope;
          const deadline = Math.min(Date.now() + 25_000, current.expiresAt, current.pollUntil);
          do {
            const payload = paginateChatEnvelope({ messages: current.messages, expiresAt: current.expiresAt, appActive: current.appActive, keepPolling: current.keepPolling, pollUntil: current.pollUntil, snapshotVersion: current.snapshotVersion, nextAfter: current.nextAfter }, cursor);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            cursor = payload.nextAfter;
            if (!current.keepPolling || Date.now() >= deadline) break;
            current = await stub.chatEnvelope(tokenHash, cursor, Math.min(5, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)))) as unknown as ChatEnvelope;
          } while (current.keepPolling && Date.now() < deadline);
          controller.close();
        },
      });
      return new Response(stream, { headers: { ...CORS, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" } });
    }
    const wait = Math.max(0, Math.min(25, Number.parseInt(url.searchParams.get("wait") || "0", 10) || 0));
    const envelope = await stub.chatEnvelope(tokenHash, after, wait) as unknown as ChatEnvelope;
    const includeContext = url.searchParams.get("context") === "1";
    if (!includeContext) {
      return response(paginateChatEnvelope({ ...envelope, snapshot: undefined, context: "omitted; request context=1 to include the snapshot" }, after));
    }
    return response(compactChatEnvelope(envelope, after));
  }
  if (request.method === "POST") return postAgentChat(request, stub, tokenHash);
  return error("not found", 404);
}

async function handleSession(request: Request, env: Env, url: URL, segments: string[]): Promise<Response> {
  const [, , sessionId, action] = segments;
  if (!sessionId) return error("not found", 404);
  const stub = env.AGENT_RELAY.getByName(sessionId);
  if (request.method === "GET" && action === "snapshot") {
    return response(await stub.snapshot(await digest(authorizedToken(request, url))));
  }
  const tokenHash = await digest(bearer(request));
  if (request.method === "GET" && action === "proposals") return response(await stub.poll(tokenHash));
  if (request.method === "POST" && action === "proposals") {
    const parsed = await readJson(request, MAX_PROPOSAL_BYTES);
    const validated = validateAgentTemplateProposal(parsed);
    if (!validated.success) return error(validated.error, 422);
    return response(await stub.submit(tokenHash, validated.data), 201);
  }
  if (request.method === "DELETE" && action === undefined) {
    await stub.revoke(tokenHash);
    return new Response(null, { status: 204, headers: CORS });
  }
  return error("not found", 404);
}

function publicResource(request: Request, url: URL): Response | null {
  if (request.method !== "GET") return null;
  if (url.pathname === "/") return response({ service: "cablesnap-agent-relay", schemaVersion: AGENT_ACCESS_SCHEMA_VERSION });
  if (url.pathname === "/v1/skill.md") return new Response(AGENT_ACCESS_SKILL, { headers: { ...CORS, "Content-Type": "text/markdown; charset=utf-8" } });
  if (url.pathname === "/v1/schema.json") return response(AGENT_ACCESS_JSON_SCHEMA);
  return null;
}

async function renewChat(request: Request, env: Env, sessionId: string): Promise<Response> {
  const body = await readJson(request, MAX_SNAPSHOT_BYTES + 1024) as { snapshot?: unknown };
  const validated = validateAgentSnapshot(body.snapshot);
  if (!validated.success) return error(validated.error, 400);
  const expiresAt = Date.now() + numericEnv(env.CHAT_TTL_SECONDS, 86400, 2, 86400) * 1000;
  await env.AGENT_RELAY.getByName(sessionId).renew(await digest(bearer(request)), validated.data, expiresAt);
  return response({ expiresAt });
}

async function postOwnerChatMessage(request: Request, stub: DurableObjectStub<RelaySession>): Promise<Response> {
  const body = await readJson(request, 4096) as { through?: unknown; kind?: unknown; text?: unknown; idempotencyKey?: unknown };
  if (body.kind === "text" || body.kind === "event") {
    if (typeof body.text !== "string" || body.text.trim().length === 0 || body.text.length > 4000) return error("expected text of 1–4000 characters", 422);
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || body.idempotencyKey.length > 128)) return error("idempotencyKey must contain at most 128 characters", 422);
    return response(await stub.submitUser(await digest(bearer(request)), { kind: body.kind, text: body.text.trim(), ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}) }), 201);
  }
  if (!Number.isInteger(body.through) || (body.through as number) < 0) return error("through must be a non-negative integer or a message", 422);
  await stub.acknowledgeMessages(await digest(bearer(request)), "owner", body.through as number);
  return response({ acknowledged: true });
}

async function handleOwnerMessages(request: Request, env: Env, url: URL, sessionId: string): Promise<Response> {
  if (request.method === "GET") {
    const after = Math.max(0, Number.parseInt(url.searchParams.get("after") || "0", 10) || 0);
    const wait = Math.max(0, Math.min(25, Number.parseInt(url.searchParams.get("wait") || "0", 10) || 0));
    const envelope = await env.AGENT_RELAY.getByName(sessionId).pollMessages(await digest(bearer(request)), after, wait);
    return response(paginateChatEnvelope({ ...envelope, nextAfter: envelope.messages.at(-1)?.seq ?? after }, after));
  }
  if (request.method === "POST") return postOwnerChatMessage(request, env.AGENT_RELAY.getByName(sessionId));
  return error("not found", 404);
}

async function handleV2(request: Request, env: Env, url: URL, segments: string[]): Promise<Response | null> {
  if (request.method === "POST" && url.pathname === "/v2/chats") return await createChat(request, env);
  if (segments[0] !== "v2" || segments[1] !== "chats" || !segments[2]) return null;
  if (segments[3] === "renew" && request.method === "POST") return renewChat(request, env, segments[2]);
  if (segments[3] === "presence" && request.method === "DELETE") {
    await env.AGENT_RELAY.getByName(segments[2]).leave(await digest(bearer(request)));
    return new Response(null, { status: 204, headers: CORS });
  }
  if (segments[3] === "messages") return handleOwnerMessages(request, env, url, segments[2]);
  return handleChat(request, env, url, segments[2]);
}

function caughtResponse(caught: unknown): Response {
  if (caught instanceof RequestError) return error(caught.message, caught.status);
  if (caught instanceof Error) {
    if (caught.message.includes("invalid token")) return error("invalid token", 401);
    if (/limit exceeded/.test(caught.message)) return error(caught.message, 429);
    if (caught.message.includes("session expired")) return error("session expired", 410);
    if (caught.message.includes("session revoked or not found")) return error("session revoked or not found", 401);
  }
  return error("internal error", 500);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      const url = new URL(request.url);
      const published = publicResource(request, url);
      if (published) return published;
      if (request.method === "POST" && url.pathname === "/v1/sessions") return await createSession(request, env);
      const segments = url.pathname.split("/").filter(Boolean);
      const v2 = await handleV2(request, env, url, segments);
      if (v2) return v2;
      if (segments[0] === "v1" && segments[1] === "sessions") return await handleSession(request, env, url, segments);
      return error("not found", 404);
    } catch (caught) {
      return caughtResponse(caught);
    }
  },
};
