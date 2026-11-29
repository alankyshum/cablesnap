import { inArray, isNull, and, eq } from "drizzle-orm";
import { validateAgentTemplateProposal, type AgentTemplateProposal } from "@/shared/agent-access";
import { uuid } from "../uuid";
import { getDrizzle, withTransaction } from "./helpers";
import { exercises, templateExercises, workoutTemplates } from "./schema";
import { getTemplateById } from "./templates";

export async function getAgentExerciseNames(): Promise<Record<string, string>> {
  const db = await getDrizzle();
  const rows = await db.select({ id: exercises.id, name: exercises.name }).from(exercises)
    .where(isNull(exercises.deleted_at)).all();
  return Object.fromEntries(rows.map((row) => [row.id, row.name]));
}

export async function importAgentTemplate(value: AgentTemplateProposal, proposalMarker?: string): Promise<string> {
  const validation = validateAgentTemplateProposal(value);
  if (!validation.success) throw new Error(validation.error);
  const proposal = validation.data.template;
  const db = await getDrizzle();
  const exerciseIds = proposal.exercises.map((exercise) => exercise.exerciseId);
  const found = await db.select({ id: exercises.id }).from(exercises)
    .where(and(inArray(exercises.id, exerciseIds), isNull(exercises.deleted_at))).all();
  if (new Set(found.map((row) => row.id)).size !== new Set(exerciseIds).size) {
    throw new Error("One or more proposed exercises are not in your library.");
  }
  const stableMarker = proposalMarker ? `agent-proposal:${proposalMarker}` : null;
  const templateId = stableMarker ? `agent-${proposalMarker}` : uuid();
  const now = Date.now();
  await withTransaction(async () => {
    if (stableMarker) {
      const existing = await db.select({ id: workoutTemplates.id }).from(workoutTemplates)
        .where(and(eq(workoutTemplates.id, templateId), eq(workoutTemplates.source, stableMarker)))
        .get();
      if (existing) return;
    }
    await db.insert(workoutTemplates).values({
      id: templateId,
      name: proposal.name,
      created_at: now,
      updated_at: now,
      is_starter: 0,
      is_curated: 0,
      source: stableMarker,
    });
    for (const [position, exercise] of proposal.exercises.entries()) {
      await db.insert(templateExercises).values({
        id: uuid(),
        template_id: templateId,
        exercise_id: exercise.exerciseId,
        position,
        target_sets: exercise.targetSets,
        target_reps: exercise.targetReps,
        rest_seconds: exercise.restSeconds,
        set_types: JSON.stringify(Array.from({ length: exercise.targetSets }, () => "normal")),
      });
    }
  });

  // Expo SQLite can swallow an implicit rollback as a successful transaction.
  // Verify the durable row and child count before the review UI reports success.
  const persisted = await getTemplateById(templateId);
  if (!persisted || persisted.exercises?.length !== proposal.exercises.length) {
    throw new Error("Workout template transaction did not persist completely");
  }
  return templateId;
}
