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

type StoredSession = {
  ownerHash: string;
  agentHash: string;
  expiresAt: number;
  snapshot: AgentSnapshot;
};
type StoredProposal = { id: string; submittedAt: string; proposal: AgentTemplateProposal };
type StoredChatMessage = { id: string; seq: number; role: "user" | "agent"; text: string; createdAt: string };

interface Env {
  AGENT_RELAY: DurableObjectNamespace<RelaySession>;
  CREATE_LIMITER: DurableObjectNamespace<CreationLimiter>;
  SESSION_TTL_SECONDS?: string;
  CREATE_RATE_LIMIT_PER_MINUTE?: string;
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
        CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
      `);
    });
  }

  async create(session: StoredSession): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO session VALUES (1, ?, ?, ?, ?)", session.ownerHash, session.agentHash, session.expiresAt, JSON.stringify(session.snapshot));
    this.ctx.storage.sql.exec("DELETE FROM proposals");
    this.ctx.storage.sql.exec("DELETE FROM messages");
    this.ctx.storage.sql.exec("DELETE FROM session_state");
    await this.ctx.storage.setAlarm(session.expiresAt);
  }

  async snapshot(agentHash: string): Promise<AgentSnapshot> {
    const row = this.active(agentHash, "agent");
    return JSON.parse(row.snapshot) as AgentSnapshot;
  }

  async chatEnvelope(agentHash: string, after: number): Promise<{ snapshot: AgentSnapshot; messages: StoredChatMessage[]; expiresAt: number }> {
    const row = this.active(agentHash, "agent");
    const messages = this.chatMessages("user", after);
    return { snapshot: JSON.parse(row.snapshot) as AgentSnapshot, messages, expiresAt: row.expires_at };
  }

  async submitText(agentHash: string, text: string): Promise<StoredChatMessage> {
    this.active(agentHash, "agent");
    const item: StoredChatMessage = { id: crypto.randomUUID(), seq: 0, role: "agent", text, createdAt: new Date().toISOString() };
    const cursor = this.ctx.storage.sql.exec("INSERT INTO messages (id, role, text, created_at) VALUES (?, ?, ?, ?) RETURNING seq", item.id, item.role, item.text, item.createdAt).toArray()[0];
    item.seq = Number(cursor.seq);
    return item;
  }

  async pollMessages(ownerHash: string, after: number): Promise<{ expiresAt: number; messages: StoredChatMessage[] }> {
    const row = this.active(ownerHash, "owner");
    const messages = this.chatMessages("agent", after);
    return { expiresAt: row.expires_at, messages };
  }

  async acknowledgeMessages(ownerHash: string, through: number): Promise<void> {
    this.active(ownerHash, "owner");
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE role = 'agent' AND seq <= ?", through);
  }

  private chatMessages(role: "user" | "agent", after: number): StoredChatMessage[] {
    return this.ctx.storage.sql.exec<{ id: string; seq: number; text: string; created_at: string }>(
      "SELECT id, seq, text, created_at FROM messages WHERE role = ? AND seq > ? ORDER BY seq ASC",
      role,
      after,
    ).toArray().map((entry) => ({ id: entry.id, seq: entry.seq, role, text: entry.text, createdAt: entry.created_at }));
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
    this.deletePayloads("revoked");
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    this.deletePayloads("expired");
  }

  private deletePayloads(state: "expired" | "revoked"): void {
    this.ctx.storage.sql.exec("DELETE FROM proposals");
    this.ctx.storage.sql.exec("DELETE FROM messages");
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
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  await env.AGENT_RELAY.getByName(sessionId).create({
    ownerHash: await digest(ownerToken), agentHash: await digest(agentToken), expiresAt, snapshot: validated.data,
  });
  const base = publicBase(request, env);
  const agentUrl = `${base}/v2/chats/${sessionId}?token=${encodeURIComponent(agentToken)}`;
  const prompt = `You are helping the user with CableSnap. Read the workout context and reply to the user through this one private endpoint: ${agentUrl}\n\nFirst GET its compact JSON (instructions, schema, history, and any user messages):\n\ncurl -A "CableSnapAgent/1.0" --max-time 30 '${agentUrl}&after=0&wait=0'\n\nPOST a short text reply as JSON, also using the descriptive User-Agent:\n\ncurl -A "CableSnapAgent/1.0" -X POST -H 'Content-Type: application/json' --data '{"kind":"text","text":"Your reply here"}' '${agentUrl}'\n\nTo wait for user replies, poll with bounded requests and advance after from each returned seq: ?after=<seq>&wait=25. Loop; do not keep a command open indefinitely. Optional streaming: curl -N --max-time 60 -A "CableSnapAgent/1.0" '${agentUrl}&stream=1&after=<seq>' and reconnect from the last cursor. Stop when the chat expires (24 hours), polling is inactive, or the user ends the conversation.\n\nIf a request returns 403 (especially x-deny-reason: host_not_allowed), DNS, or a proxy error, your sandbox is blocking network egress. Tell the user to allow the relay domain: in Claude, Settings > Capabilities > code execution > Allow network egress and add the domain or choose All domains; in ChatGPT Work or Codex, enable internet access or add the domain. Do not try workarounds.\n\nKeep this private URL secret.`;
  return response({ sessionId, expiresAt, ownerToken, agentUrl, prompt }, 201);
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
          const deadline = Date.now() + 60_000;
          while (Date.now() < deadline) {
            const current = await stub.chatEnvelope(tokenHash, cursor) as { snapshot: AgentSnapshot; messages: StoredChatMessage[]; expiresAt: number };
            for (const message of current.messages) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
              cursor = Math.max(cursor, message.seq);
            }
            if (current.messages.length === 0) controller.enqueue(encoder.encode(`: connected after=${cursor}\n\n`));
            await new Promise((resolve) => setTimeout(resolve, 5000));
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { ...CORS, "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    let envelope = await stub.chatEnvelope(tokenHash, after) as { snapshot: AgentSnapshot; messages: StoredChatMessage[]; expiresAt: number };
    const wait = Math.max(0, Math.min(25, Number.parseInt(url.searchParams.get("wait") || "0", 10) || 0));
    if (wait > 0 && envelope.messages.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      envelope = await stub.chatEnvelope(tokenHash, after) as typeof envelope;
    }
    const envelopeSize = new TextEncoder().encode(JSON.stringify(envelope)).byteLength;
    if (envelopeSize > 60 * 1024) return error("compact chat payload exceeds 60 KB", 413);
    return response({ ...envelope, schema: AGENT_ACCESS_JSON_SCHEMA, skill: AGENT_ACCESS_SKILL });
  }
  if (request.method === "POST") {
    const body = await readJson(request, 8 * 1024) as { kind?: unknown; text?: unknown };
    if (body.kind !== "text" || typeof body.text !== "string" || body.text.trim().length === 0 || body.text.length > 4000) {
      return error("expected a text message of 1–4000 characters", 422);
    }
    return response(await stub.submitText(tokenHash, body.text.trim()), 201);
  }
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

async function handleV2(request: Request, env: Env, url: URL, segments: string[]): Promise<Response | null> {
  if (request.method === "POST" && url.pathname === "/v2/chats") return await createChat(request, env);
  if (segments[0] !== "v2" || segments[1] !== "chats" || !segments[2]) return null;
  if (segments[3] !== "messages") return await handleChat(request, env, url, segments[2]);
  if (request.method === "GET") {
    const after = Math.max(0, Number.parseInt(url.searchParams.get("after") || "0", 10) || 0);
    return response(await env.AGENT_RELAY.getByName(segments[2]).pollMessages(await digest(bearer(request)), after));
  }
  if (request.method === "POST") {
    const body = await readJson(request, 1024) as { through?: unknown };
    if (!Number.isInteger(body.through) || (body.through as number) < 0) return error("through must be a non-negative integer", 422);
    await env.AGENT_RELAY.getByName(segments[2]).acknowledgeMessages(await digest(bearer(request)), body.through as number);
    return response({ acknowledged: true });
  }
  return error("not found", 404);
}

function caughtResponse(caught: unknown): Response {
  if (caught instanceof RequestError) return error(caught.message, caught.status);
  if (caught instanceof Error) {
    if (caught.message.includes("invalid token")) return error("invalid token", 401);
    if (caught.message.includes("proposal limit exceeded")) return error("proposal limit exceeded", 429);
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
