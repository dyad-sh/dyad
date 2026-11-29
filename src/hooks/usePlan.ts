import { useEffect } from "react";
import { useSetAtom, useAtomValue } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { planStateAtom, savedPlanFileByChatIdAtom } from "@/atoms/planAtoms";
import { selectedChatIdAtom } from "@/atoms/chatAtoms";
import { planClient } from "@/ipc/types/plan";
import { queryKeys } from "@/lib/queryKeys";
import { usePlanDocument } from "@/hooks/usePlanDocument";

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
  const setSavedPlanFiles = useSetAtom(savedPlanFileByChatIdAtom);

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
      setSavedPlanFiles((prev) =>
        new Map(prev).set(chatId, {
          id: savedPlan.id,
          chatId: savedPlan.chatId,
          title: savedPlan.title,
          summary: savedPlan.summary,
          content: savedPlan.content,
        }),
      );
    }
  }, [savedPlan, chatId, hasPlanInMemory, setPlanState, setSavedPlanFiles]);

  return {
    savedPlan,
    hasPlanInMemory,
    isLoading,
  };
}
