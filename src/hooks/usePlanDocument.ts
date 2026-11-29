import { useMemo } from "react";
import type { createStore } from "jotai";
import { useAtomValue } from "jotai";
import { selectAtom } from "jotai/utils";

import {
  planStateAtom,
  savedPlanFileByChatIdAtom,
  type PlanData,
  type PlanState,
  type SavedPlanFile,
} from "@/atoms/planAtoms";

type JotaiStore = ReturnType<typeof createStore>;

export function readPlanDocument(
  store: Pick<JotaiStore, "get">,
  chatId: number,
): PlanData | undefined {
  return store.get(planStateAtom).plansByChatId.get(chatId);
}

export function usePlanDocument(
  chatId: number | null | undefined,
): PlanData | undefined {
  return useAtomValue(
    useMemo(
      () =>
        selectAtom(
          planStateAtom,
          (state: PlanState) =>
            chatId == null ? undefined : state.plansByChatId.get(chatId),
          Object.is,
        ),
      [chatId],
    ),
  );
}

/** The saved plan file that the chat's plan in memory was loaded from. */
export function useLoadedPlanFile(
  chatId: number | null | undefined,
): SavedPlanFile | undefined {
  return useAtomValue(
    useMemo(
      () =>
        selectAtom(savedPlanFileByChatIdAtom, (files) =>
          chatId == null ? undefined : files.get(chatId),
        ),
      [chatId],
    ),
  );
}

export function useIsPlanAccepted(chatId: number | null | undefined): boolean {
  return useAtomValue(
    useMemo(
      () =>
        selectAtom(planStateAtom, (state: PlanState) =>
          chatId == null ? false : state.acceptedChatIds.has(chatId),
        ),
      [chatId],
    ),
  );
}
