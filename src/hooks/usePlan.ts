import { useCallback, useEffect } from "react";
import { useSetAtom, useAtomValue } from "jotai";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryFilters,
} from "@tanstack/react-query";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { planStateAtom } from "@/atoms/planAtoms";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { planClient } from "@/ipc/types/plan";
import { queryKeys } from "@/lib/queryKeys";
import { usePlanDocument } from "@/hooks/usePlanDocument";
import { useRegisterEntityDisposer } from "@/state_machines/react";

/**
 * Loads a saved plan from disk and syncs it into memory state for the current chat.
 *
 * @param options.enabled - Extra condition to suppress the query (e.g. while plan is streaming). Defaults to true.
 */
export function usePlan({ enabled = true }: { enabled?: boolean } = {}) {
  const chatId = useAtomValue(selectedChatIdAtom);
  const appId = useAtomValue(selectedAppIdAtom);
  const planDocument = usePlanDocument(chatId);
  const setPlanState = useSetAtom(planStateAtom);

  const hasPlanInMemory = planDocument !== undefined;

  const { data: savedPlan, isLoading } = useQuery({
    queryKey: queryKeys.plans.forChat({
      appId: appId ?? null,
      chatId: chatId ?? null,
    }),
    queryFn: async () => {
      if (!appId || !chatId) return null;
      return planClient.getPlanForChat({ appId, chatId });
    },
    enabled: !!appId && !!chatId && !hasPlanInMemory && enabled,
    staleTime: 1000 * 60 * 5, // 5 minutes
    // Local IPC read: do not pause it when Chromium reports offline.
    networkMode: "always",
    // The query is disabled while the plan is in memory, so it does not
    // refetch. Keep the loaded plan for the session: the plan file name
    // tooltips read its slug (for example a legacy `chat-N-<date>` file) from
    // this cache. Chat deletion removes the entry: see
    // useRemovePlanQueriesOnChatDeleted.
    gcTime: Infinity,
  });

  // Sync saved plan into memory state
  useEffect(() => {
    if (savedPlan && chatId && !hasPlanInMemory) {
      setPlanState((prev) => {
        const nextPlans = new Map(prev.plansByChatId);
        nextPlans.set(chatId, {
          content: savedPlan.content,
          title: savedPlan.title,
          summary: savedPlan.summary ?? undefined,
        });
        return {
          ...prev,
          plansByChatId: nextPlans,
        };
      });
    }
  }, [savedPlan, chatId, hasPlanInMemory, setPlanState]);

  return {
    savedPlan,
    hasPlanInMemory,
    isLoading,
  };
}

/** Matches every cached `plans.forChat` entry for one chat, in any app. */
export function planQueriesForChat(chatId: number): QueryFilters {
  return {
    queryKey: queryKeys.plans.all,
    predicate: (query) =>
      query.queryKey[1] === "forChat" && query.queryKey[3] === chatId,
  };
}

/**
 * Removes every cached `plans.forChat` entry for a deleted chat, so a later
 * chat with the same id does not show the deleted chat's plan file name.
 */
export function removePlanQueriesForChat(
  queryClient: QueryClient,
  chatId: number,
): void {
  queryClient.removeQueries(planQueriesForChat(chatId));
}

/**
 * Removes a chat's cached plans when the chat is deleted from anywhere: this
 * window's sidebar, another window, or with its app. Mount it once per window.
 */
export function useRemovePlanQueriesOnChatDeleted(): void {
  const queryClient = useQueryClient();
  const removePlans = useCallback(
    (chatId: number) => removePlanQueriesForChat(queryClient, chatId),
    [queryClient],
  );
  useRegisterEntityDisposer("chat", removePlans);
}
