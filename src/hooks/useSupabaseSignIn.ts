import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  acknowledgeConnectionFlow,
  cancelConnectionFlow,
  startConnectionFlow,
  useConnectionFlow,
} from "@/hooks/useConnectionFlow";
import { useSettings } from "@/hooks/useSettings";
import { buildOAuthLoginUrl } from "@/connection_flow/oauth_deep_link";
import { ipc } from "@/ipc/types";
import { getErrorMessage } from "@/lib/errors";
import { queryKeys } from "@/lib/queryKeys";

interface SupabaseSignInInitiator {
  appId?: number;
  reconnect: boolean;
  /** The initiating surface is mounted and will handle the outcome itself. */
  mounted: boolean;
  /**
   * The initiating surface's post-sign-in step, such as the connector's
   * legacy-link recovery. Kept with the operation so it still runs when the
   * initiator unmounts during OAuth and another surface handles the outcome.
   */
  onConnected: () => Promise<void>;
}

// Module scope, so a sign-in outcome is still handled and acknowledged after
// the initiating surface unmounts. The chat banner can be dismissed, and every
// surface unmounts on navigation while the browser OAuth step is open.
const supabaseSignInInitiators = new Map<string, SupabaseSignInInitiator>();
// Outcomes (operation id + revision) already claimed by a mounted surface, so
// the connector, the chat banner and Settings never toast or acknowledge the
// same outcome twice when several are mounted together.
const handledSupabaseSignInOutcomes = new Set<string>();

/**
 * Starts Supabase OAuth and handles its outcome exactly once across every
 * mounted Supabase sign-in surface. After settings and Supabase queries
 * refresh, the initiating surface's `onConnected` runs, whichever surface
 * handles the outcome.
 */
export function useSupabaseSignIn({
  appId,
  reconnect = false,
  onConnected,
}: {
  appId?: number;
  reconnect?: boolean;
  onConnected?: () => Promise<void>;
}) {
  const { t } = useTranslation("home");
  const { settings } = useSettings();
  const queryClient = useQueryClient();
  const { flowState, isFlowActive } = useConnectionFlow("supabase");
  const startedOperation = useRef<string | null>(null);
  const isMounted = useRef(false);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  // A completed flow can outlive its initiating surface. Other or re-mounted
  // surfaces must still allow another sign-in (for example to add an org).
  const isFinishing =
    flowState.status === "connected" &&
    flowState.invocationRef.operationId === startedOperation.current;

  useEffect(() => {
    isMounted.current = true;
    const operationId = startedOperation.current;
    const initiator = operationId && supabaseSignInInitiators.get(operationId);
    if (initiator) initiator.mounted = true;
    return () => {
      isMounted.current = false;
      const operationId = startedOperation.current;
      const initiator =
        operationId && supabaseSignInInitiators.get(operationId);
      if (initiator) initiator.mounted = false;
    };
  }, []);

  useEffect(() => {
    if (
      flowState.status !== "connected" &&
      flowState.status !== "failed" &&
      flowState.status !== "cancelled"
    ) {
      return;
    }
    const { operationId } = flowState.invocationRef;
    const initiator = supabaseSignInInitiators.get(operationId);
    // A mounted initiator handles its own outcome. Otherwise any mounted
    // surface handles it once, on behalf of the initiator when it is known.
    if (operationId !== startedOperation.current && initiator?.mounted) return;
    const outcomeKey = `${operationId}:${flowState.revision}`;
    if (handledSupabaseSignInOutcomes.has(outcomeKey)) return;
    handledSupabaseSignInOutcomes.add(outcomeKey);
    supabaseSignInInitiators.delete(operationId);
    // With no known initiator (for example a flow started before a renderer
    // reload), this surface handles the outcome as its own.
    const outcome = initiator ?? {
      appId,
      reconnect,
      onConnected: async () => {
        await onConnectedRef.current?.();
      },
    };

    void (async () => {
      try {
        if (flowState.status === "connected") {
          const outcomeAppId = outcome.appId;
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: queryKeys.settings.all }),
            queryClient.invalidateQueries({ queryKey: queryKeys.supabase.all }),
            outcomeAppId === undefined
              ? Promise.resolve()
              : queryClient.invalidateQueries({
                  queryKey: queryKeys.apps.detail({ appId: outcomeAppId }),
                }),
          ]);
          await outcome.onConnected();
          if (outcome.reconnect) {
            toast.success(t("integrations.supabase.reconnectedSuccess"));
          }
        } else if (flowState.status === "failed") {
          if (flowState.reason === "timeout") {
            toast.warning(t("integrations.supabase.signInTimedOut"));
          } else if (flowState.reason !== "user_cancelled") {
            toast.error(
              flowState.message ?? t("integrations.supabase.connectFailed"),
            );
          }
        }
      } finally {
        await acknowledgeConnectionFlow("supabase", flowState.invocationRef);
      }
    })().catch((error) => toast.error(getErrorMessage(error)));
  }, [appId, flowState, queryClient, t, reconnect]);

  const signIn = useCallback(async () => {
    try {
      if (!settings || isFlowActive || isFinishing) return;
      // Starting is a no-op while a flow is already active (double-click).
      const { started, invocationRef } = await startConnectionFlow("supabase");
      if (!started) return;
      startedOperation.current = invocationRef.operationId;
      supabaseSignInInitiators.set(invocationRef.operationId, {
        appId,
        reconnect,
        mounted: isMounted.current,
        // Reads the ref at call time, so an unmounted initiator still runs the
        // callback from its last render.
        onConnected: async () => {
          await onConnectedRef.current?.();
        },
      });
      try {
        if (settings.isTestMode) {
          await ipc.supabase.fakeConnectAndSetProject({
            appId,
            fakeProjectId: "fake-project-id",
          });
        } else {
          await ipc.system.openExternalUrl(
            buildOAuthLoginUrl("supabase", invocationRef),
          );
        }
      } catch (error) {
        await cancelConnectionFlow("supabase", invocationRef);
        throw error;
      }
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  }, [appId, isFinishing, isFlowActive, reconnect, settings]);

  const cancel = useCallback(() => {
    if ("invocationRef" in flowState) {
      void cancelConnectionFlow("supabase", flowState.invocationRef).catch(
        (error) => toast.error(getErrorMessage(error)),
      );
    }
  }, [flowState]);

  return { flowState, isFlowActive, isFinishing, signIn, cancel };
}
