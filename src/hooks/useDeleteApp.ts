import { useMutation } from "@tanstack/react-query";
import { useSetAtom } from "jotai";
import { removeNeonReconnectionDismissalsAtom } from "@/atoms/neonAtoms";
import { removeSupabaseReconnectionDismissalsAtom } from "@/atoms/supabaseAtoms";
import { ipc } from "@/ipc/types";

function useRemoveReconnectionDismissals() {
  const removeNeon = useSetAtom(removeNeonReconnectionDismissalsAtom);
  const removeSupabase = useSetAtom(removeSupabaseReconnectionDismissalsAtom);
  return (appIds: readonly number[]) => {
    removeNeon(appIds);
    removeSupabase(appIds);
  };
}

export function useDeleteApp() {
  const removeDismissals = useRemoveReconnectionDismissals();
  return useMutation({
    mutationFn: (appId: number) => ipc.app.deleteApp({ appId }),
    onSuccess: (_result, appId) => removeDismissals([appId]),
  });
}

export function useDeleteApps() {
  const removeDismissals = useRemoveReconnectionDismissals();
  return useMutation({
    mutationFn: (appIds: number[]) => ipc.app.deleteApps({ appIds }),
    onSuccess: ({ results }) =>
      removeDismissals(
        results
          .filter((result) => result.success)
          .map((result) => result.appId),
      ),
  });
}
