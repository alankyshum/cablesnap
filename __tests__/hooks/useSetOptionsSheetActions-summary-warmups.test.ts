import { act, renderHook, waitFor } from "@testing-library/react-native";
import type { SetType, WorkoutSet } from "../../lib/types";
import type { ExerciseGroup } from "../../components/session/types";
import { useSetOptionsSheetActions } from "../../hooks/useSetOptionsSheetActions";
import { useSummaryData } from "../../hooks/useSummaryData";

const mockPersistedTypes = new Map<string, SetType>();
const mockUpdateSetType = jest.fn(async (id: string, type: SetType) => {
  mockPersistedTypes.set(id, type);
});

jest.mock("../../lib/db", () => ({
  updateSetType: (id: string, type: SetType) => mockUpdateSetType(id, type),
  updateSetTempo: jest.fn(),
  getAppSetting: jest.fn(async () => "1"),
  setAppSetting: jest.fn(async () => undefined),
  getBodySettings: jest.fn(async () => ({ weight_unit: "kg" })),
  getSessionById: jest.fn(async () => ({ id: "session-1", duration_seconds: 60 })),
  getSessionComparison: jest.fn(async () => null),
  getSessionPRs: jest.fn(async () => []),
  getSessionRepPRs: jest.fn(async () => []),
  getSessionDurationPRs: jest.fn(async () => []),
  getSessionSetCount: jest.fn(async () => 20),
  getSessionSets: jest.fn(async () => []),
  getSessionWeightIncreases: jest.fn(async () => []),
  getExercisesByIds: jest.fn(async () => ({})),
  buildAchievementContext: jest.fn(async () => ({})),
  getEarnedAchievementIds: jest.fn(async () => []),
  saveEarnedAchievements: jest.fn(async () => undefined),
  getEffectivePromoCaption: jest.fn(async () => ""),
  getShareSettings: jest.fn(async () => ({ promo_caption_enabled: false })),
  getSyncLogForSession: jest.fn(async () => null),
}));

jest.mock("../../lib/achievements", () => ({
  evaluateAchievements: jest.fn(() => []),
}));

jest.mock("../../components/ui/bna-toast", () => ({
  useToast: () => ({ info: jest.fn() }),
}));

jest.mock("expo-haptics", () => ({
  selectionAsync: jest.fn(),
  impactAsync: jest.fn(),
  ImpactFeedbackStyle: { Medium: "medium" },
}));

function makeSet(exerciseIndex: number, setNumber: number): WorkoutSet {
  const id = `exercise-${exerciseIndex}-set-${setNumber}`;
  mockPersistedTypes.set(id, "normal");
  return {
    id,
    session_id: "session-1",
    exercise_id: `exercise-${exerciseIndex}`,
    set_number: setNumber,
    weight: 20,
    reps: 10,
    completed: true,
    completed_at: 1,
    rpe: null,
    notes: "",
    link_id: null,
    round: null,
    tempo: null,
    swapped_from_exercise_id: null,
    set_type: "normal",
    duration_seconds: null,
    exercise_position: exerciseIndex,
  };
}

describe("workout summary warm-up persistence", () => {
  beforeEach(() => {
    mockPersistedTypes.clear();
    mockUpdateSetType.mockClear();
  });

  it("persists one warm-up per exercise and summarizes 5 warm-up / 20 working", async () => {
    const groups = Array.from({ length: 5 }, (_, exerciseIndex): ExerciseGroup => ({
      exercise_id: `exercise-${exerciseIndex}`,
      name: `Exercise ${exerciseIndex + 1}`,
      sets: Array.from({ length: 5 }, (_, setIndex) => makeSet(exerciseIndex, setIndex + 1)),
      link_id: null,
      is_voltra: false,
      is_bodyweight: false,
      trackingMode: "reps",
      equipment: "other",
      exercise_position: exerciseIndex,
    }));

    const completedSets = groups.flatMap((group) => group.sets);
    // Deliberately defer the React state updater. The persisted set type must be
    // resolved from current props, not from a variable mutated inside setState's
    // updater, which React is free to schedule later.
    const setGroups = jest.fn(() => undefined);
    const { result } = renderHook(() => useSetOptionsSheetActions({ groups, setGroups }));

    for (let exerciseIndex = 0; exerciseIndex < 5; exerciseIndex++) {
      await act(async () => {
        await result.current.handleCycleSetType(`exercise-${exerciseIndex}-set-1`);
      });
    }

    const persistedCompletedTypes = completedSets.map(
      (set) => mockPersistedTypes.get(set.id) ?? set.set_type,
    );
    const warmupCount = persistedCompletedTypes.filter((type) => type === "warmup").length;
    const workingCount = persistedCompletedTypes.filter((type) => type !== "warmup").length;

    expect(warmupCount).toBe(5);
    expect(workingCount).toBe(20);

    const db = require("../../lib/db");
    db.getSessionSets.mockResolvedValue(completedSets.map((set) => ({
      ...set,
      set_type: mockPersistedTypes.get(set.id) ?? set.set_type,
    })));
    const { result: summaryResult } = renderHook(() => useSummaryData("session-1"));

    await waitFor(() => {
      expect(summaryResult.current.sets).toHaveLength(25);
    });
    expect(summaryResult.current.setsBreakdown).toBe("20 working · 5 warm-up");
  });
});
