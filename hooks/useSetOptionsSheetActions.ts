/* eslint-disable react-hooks/exhaustive-deps */
import { useCallback, useState } from "react";
import * as Haptics from "expo-haptics";
import { useToast } from "@/components/ui/bna-toast";
import {
  updateSetType,
  updateSetTempo,
  getAppSetting,
  setAppSetting,
} from "../lib/db";
import { SET_TYPE_CYCLE } from "../lib/types";
import type { SetType } from "../lib/types";
import type { ExerciseGroup } from "../components/session/types";

type UseSetTypeActionsArgs = {
  groups?: ExerciseGroup[];
  setGroups: React.Dispatch<React.SetStateAction<ExerciseGroup[]>>;
};

export function useSetOptionsSheetActions({ groups, setGroups }: UseSetTypeActionsArgs) {
  const { info: showToast } = useToast();
  const [setOptionsSheetSetId, setSetOptionsSheetSetId] = useState<string | null>(null);

  const handleCycleSetType = useCallback(async (setId: string) => {
    const currentSet = groups?.flatMap((group) => group.sets).find((set) => set.id === setId);
    const idx = currentSet ? SET_TYPE_CYCLE.indexOf(currentSet.set_type) : -1;
    const newType = SET_TYPE_CYCLE[(idx + 1) % SET_TYPE_CYCLE.length];

    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        sets: g.sets.map((s) => (
          s.id === setId ? { ...s, set_type: newType } : s
        )),
      }))
    );
    const persistedIds = currentSet
      ? [...new Set([
          currentSet.id,
          currentSet.left?.id,
          currentSet.right?.id,
        ].filter((id): id is string => Boolean(id)))]
      : [setId];
    await Promise.all(persistedIds.map((id) => updateSetType(id, newType)));
    Haptics.selectionAsync();

    if (newType === "dropset" || newType === "failure") {
      const shown = await getAppSetting("set_type_tooltip_shown");
      if (!shown) {
        showToast("Dropsets count toward volume. Failure sets help track intensity.");
        await setAppSetting("set_type_tooltip_shown", "1");
      }
    }
    if (newType === "warmup") {
      const shown = await getAppSetting("warmup_tooltip_shown");
      if (!shown) {
        showToast("Set marked as warm-up. Warm-up sets are excluded from volume and PR tracking.");
        await setAppSetting("warmup_tooltip_shown", "1");
      }
    }
  }, [groups]);

  const handleLongPressSetType = useCallback((setId: string) => {
    Haptics.selectionAsync();
    setSetOptionsSheetSetId(setId);
  }, []);

  const handleSelectSetType = useCallback(async (type: SetType) => {
    const setId = setOptionsSheetSetId;
    if (!setId) return;
    setSetOptionsSheetSetId(null);
    const currentSet = groups?.flatMap((group) => group.sets).find((set) => set.id === setId);
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        sets: g.sets.map((s) => (
          s.id === setId ? { ...s, set_type: type } : s
        )),
      }))
    );
    const persistedIds = currentSet
      ? [...new Set([
          currentSet.id,
          currentSet.left?.id,
          currentSet.right?.id,
        ].filter((id): id is string => Boolean(id)))]
      : [setId];
    await Promise.all(persistedIds.map((id) => updateSetType(id, type)));
    Haptics.selectionAsync();
  }, [groups, setOptionsSheetSetId]);

  // BLD-1158: save tempo for a specific set (called from SetOptionsSheet).
  const handleSaveTempo = useCallback(async (setId: string, tempo: string | null) => {
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        sets: g.sets.map((s) => s.id === setId ? { ...s, tempo } : s),
      }))
    );
    await updateSetTempo(setId, tempo);
  }, []);

  return {
    setOptionsSheetSetId,
    setSetOptionsSheetSetId,
    handleCycleSetType,
    handleLongPressSetType,
    handleSelectSetType,
    handleSaveTempo,
  };
}
