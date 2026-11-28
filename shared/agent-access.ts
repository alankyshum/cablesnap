// BLD-5100: one versioned contract consumed by the app and Worker.
export const AGENT_ACCESS_SCHEMA_VERSION = "1" as const;
export const MAX_PROPOSAL_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_PROPOSALS_PER_SESSION = 20;

export type AgentAccessScope = {
  sessions: boolean;
  templates: boolean;
  exerciseLibrary: boolean;
  personalRecords: boolean;
};

export type AgentTemplateExercise = {
  exerciseId: string;
  targetSets: number;
  targetReps: string;
  restSeconds: number;
};

export type AgentTemplateProposal = {
  schemaVersion: typeof AGENT_ACCESS_SCHEMA_VERSION;
  kind: "template-proposal";
  template: {
    name: string;
    notes?: string;
    exercises: AgentTemplateExercise[];
  };
};

export type AgentSnapshot = {
  schemaVersion: typeof AGENT_ACCESS_SCHEMA_VERSION;
  generatedAt: string;
  range: { from: string; to: string; days: number };
  scope: AgentAccessScope;
  sessions: unknown[];
  templates: unknown[];
  exerciseLibrary: unknown[];
  personalRecords: unknown[];
};

export type ProposalValidation =
  | { success: true; data: AgentTemplateProposal }
  | { success: false; error: string };
export type SnapshotValidation =
  | { success: true; data: AgentSnapshot }
  | { success: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const hasOnlyKeys = (value: Record<string, unknown>, allowed: string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

const validDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function validateSnapshotScope(value: unknown): value is AgentAccessScope {
  if (!isRecord(value)) return false;
  const fields = ["sessions", "templates", "exerciseLibrary", "personalRecords"] as const;
  return Object.keys(value).length === fields.length && fields.every((field) => typeof value[field] === "boolean");
}

export function validateAgentSnapshot(value: unknown): SnapshotValidation {
  if (!isRecord(value) || value.schemaVersion !== AGENT_ACCESS_SCHEMA_VERSION) {
    return { success: false, error: "Unsupported or missing schemaVersion" };
  }
  const expectedKeys = ["schemaVersion", "generatedAt", "range", "scope", "sessions", "templates", "exerciseLibrary", "personalRecords"];
  if (Object.keys(value).some((key) => !expectedKeys.includes(key)) || !validDate(value.generatedAt) || !isRecord(value.range)) {
    return { success: false, error: "Snapshot shape is invalid" };
  }
  const { range } = value;
  if (!validDate(range.from) || !validDate(range.to) || !Number.isInteger(range.days) ||
      (range.days as number) < 1 || (range.days as number) > 3650 || !validateSnapshotScope(value.scope)) {
    return { success: false, error: "Snapshot range or scope is invalid" };
  }
  if (![value.sessions, value.templates, value.exerciseLibrary, value.personalRecords].every(Array.isArray)) {
    return { success: false, error: "Snapshot collections must be arrays" };
  }
  return { success: true, data: value as AgentSnapshot };
}

function validateExercise(value: unknown, index: number): AgentTemplateExercise | string {
  if (!isRecord(value) || !hasOnlyKeys(value, ["exerciseId", "targetSets", "targetReps", "restSeconds"]) ||
      !boundedString(value.exerciseId, 128) ||
      !Number.isInteger(value.targetSets) || (value.targetSets as number) < 1 || (value.targetSets as number) > 20 ||
      !boundedString(value.targetReps, 40) || !Number.isInteger(value.restSeconds) ||
      (value.restSeconds as number) < 0 || (value.restSeconds as number) > 1800) {
    return `template.exercises[${index}] is invalid`;
  }
  return {
    exerciseId: value.exerciseId,
    targetSets: value.targetSets as number,
    targetReps: value.targetReps,
    restSeconds: value.restSeconds as number,
  };
}

function validateTemplate(value: Record<string, unknown>): AgentTemplateProposal["template"] | string {
  if (!hasOnlyKeys(value, ["name", "notes", "exercises"]) || !boundedString(value.name, 100)) return "template.name must contain 1–100 characters";
  if (value.notes !== undefined && (typeof value.notes !== "string" || value.notes.length > 500)) return "template.notes must be at most 500 characters";
  if (!Array.isArray(value.exercises) || value.exercises.length < 1 || value.exercises.length > 30) return "template.exercises must contain 1–30 items";
  const exercises: AgentTemplateExercise[] = [];
  for (const [index, item] of value.exercises.entries()) {
    const exercise = validateExercise(item, index);
    if (typeof exercise === "string") return exercise;
    exercises.push(exercise);
  }
  return { name: value.name, ...(typeof value.notes === "string" ? { notes: value.notes } : {}), exercises };
}

export function validateAgentTemplateProposal(value: unknown): ProposalValidation {
  if (!isRecord(value) || value.schemaVersion !== AGENT_ACCESS_SCHEMA_VERSION) return { success: false, error: "Unsupported or missing schemaVersion" };
  if (!hasOnlyKeys(value, ["schemaVersion", "kind", "template"]) || value.kind !== "template-proposal" || !isRecord(value.template)) {
    return { success: false, error: "Expected a template-proposal with only supported fields" };
  }
  const template = validateTemplate(value.template);
  if (typeof template === "string") return { success: false, error: template };
  return { success: true, data: { schemaVersion: AGENT_ACCESS_SCHEMA_VERSION, kind: "template-proposal", template } };
}

export const AGENT_ACCESS_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://cablesnap-agent-relay.alankyshum.workers.dev/v1/schema.json",
  title: "CableSnap agent template proposal",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "template"],
  properties: {
    schemaVersion: { const: AGENT_ACCESS_SCHEMA_VERSION },
    kind: { const: "template-proposal" },
    template: {
      type: "object",
      additionalProperties: false,
      required: ["name", "exercises"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100 },
        notes: { type: "string", maxLength: 500 },
        exercises: {
          type: "array", minItems: 1, maxItems: 30,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["exerciseId", "targetSets", "targetReps", "restSeconds"],
            properties: {
              exerciseId: { type: "string", minLength: 1, maxLength: 128 },
              targetSets: { type: "integer", minimum: 1, maximum: 20 },
              targetReps: { type: "string", minLength: 1, maxLength: 40 },
              restSeconds: { type: "integer", minimum: 0, maximum: 1800 },
            },
          },
        },
      },
    },
  },
} as const;

export const AGENT_ACCESS_SKILL = `# CableSnap Agent access (schema ${AGENT_ACCESS_SCHEMA_VERSION})\n\nThe shared workout history is private and temporary. Analyze it without changing user data and use only exercise IDs present in it.\n\nSend requests with a descriptive User-Agent header, for example: User-Agent: CableSnapAgent/1.0.\n\n- POST text or one validated template proposal to the single token-signed chat URL. Reply through CableSnap, not only in the agent chat. Do not request separate schema or skill URLs.\n- Poll replies with a bounded GET request such as curl -A "CableSnapAgent/1.0" --max-time 30 "<chat-url>?after=<seq>&wait=25".\n- Optional streaming: curl -N --max-time 60 -A "CableSnapAgent/1.0" "<chat-url>?stream=1&after=<seq>" and reconnect from the last sequence.\n- If HTTP 403 (including x-deny-reason: host_not_allowed), DNS, or proxy errors occur, ask the user to enable “Code execution and file creation” and “Allow network egress”. Do not assert an exact menu path. Do not attempt workarounds.\n- Never expose the token URL, request owner endpoints, or retain the snapshot beyond this chat.\n`;
