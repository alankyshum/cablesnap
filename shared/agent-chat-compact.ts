import type { AgentSnapshot } from "./agent-access.ts";

type UnknownRow = Record<string, unknown>;

export function compactAgentChatSnapshot(snapshot: AgentSnapshot, defaultWeightUnit = "kg"): AgentSnapshot {
  const library = snapshot.exerciseLibrary as UnknownRow[];
  const exerciseIndex = new Map(library.map((exercise, index) => [exercise.id, index]));
  const sessions = (snapshot.sessions as UnknownRow[]).map((session) => {
    const startedAt = Number(session.started_at);
    const sets = (session.sets as UnknownRow[]).map((set) => [
      exerciseIndex.get(set.exercise_id) ?? -1,
      set.set_number,
      set.weight,
      set.reps,
      set.set_type,
      set.stack_unit_at_log || defaultWeightUnit,
      set.completed,
      startedAt,
    ]);
    return [startedAt, session.name, session.duration_seconds, session.notes || "", sets];
  });
  const templates = (snapshot.templates as UnknownRow[]).map((template) => [
    template.name,
    (template.exercises as UnknownRow[]).map((exercise) => [
      exerciseIndex.get(exercise.exercise_id) ?? -1,
      exercise.target_sets,
      exercise.target_reps,
      exercise.rest_seconds,
    ]),
  ]);
  const personalRecords = (snapshot.personalRecords as UnknownRow[]).map((record) => [
    exerciseIndex.get(record.exerciseId) ?? -1,
    record.maxWeight,
  ]);
  return {
    ...snapshot,
    sessions,
    templates,
    exerciseLibrary: library.map((exercise) => [exercise.id, exercise.name]),
    personalRecords,
  };
}
