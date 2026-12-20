import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { selectedAppIdAtom } from "@/atoms/appAtoms";
import { useAtomValue } from "jotai";
import { isWorkspaceRuntimeId } from "../../shared/workspace_runtime_id";
import { ipc, type AppOutput } from "@/ipc/types";
import { showError, showInputRequest } from "@/lib/toast";
import { shouldShowPnpmMinimumReleaseAgeWarning } from "@/lib/schemas";
import { useAppRunRemoteManager } from "@/app_run/AppRunRemoteProvider";
import { useAppRunState } from "./useAppRun";
import { useSettings } from "./useSettings";
import { usePreviewErrorFacade } from "@/app_wiring/preview_error_facade";
import { usePackageManagerWarningStore } from "@/package_manager_warnings/PackageManagerWarningProvider";
import { useMachineMutation } from "@/distributed_machines/use_machine_mutation";
import type {
  AppRunAdmission,
  AppRunRemoteManager,
  AppRunOperationInput,
  AppRunRefusal,
} from "@/app_run/remote_manager";
import type { AppRunOperationOutcome } from "@/app_run/operations";

const CLOUD_SYNC_ERROR_TOAST_WINDOW_MS = 30_000;

// Workspace runtimes whose explicit start or restart is still restoring or
// refreshing the worktree, before anything reaches the app-run machine.
// Module-level because the preview's loading state comes from PreviewPanel
// while its toolbar restarts through PreviewIframe's own hook.
const preparingRuntimes = new Set<number>();
const preparingListeners = new Set<() => void>();

function subscribePreparing(listener: () => void) {
  preparingListeners.add(listener);
  return () => preparingListeners.delete(listener);
}

function setPreparing(runtimeId: number, preparing: boolean) {
  if (preparing) preparingRuntimes.add(runtimeId);
  else preparingRuntimes.delete(runtimeId);
  for (const listener of preparingListeners) listener();
}

/** Resolves to whether the start or restart should be dispatched. */
async function prepareWorkspacePreview(runtimeId: number): Promise<boolean> {
  if (!isWorkspaceRuntimeId(runtimeId)) return true;
  // A second click while the first is preparing would dispatch twice.
  if (preparingRuntimes.has(runtimeId)) return false;
  setPreparing(runtimeId, true);
  try {
    await ipc.workspace.preparePreview({ runtimeAppId: runtimeId });
    return true;
  } catch (error) {
    // Most callers run this in the background, where a rejection only
    // reaches the console.
    showError(error);
    return false;
  } finally {
    setPreparing(runtimeId, false);
  }
}

function classifyAppRunOutcome(outcome: AppRunOperationOutcome) {
  if (outcome.kind === "succeeded") return { kind: "succeeded" } as const;
  if (outcome.kind === "failed") {
    return { kind: "failed", error: outcome.error } as const;
  }
  return outcome.reason === "superseded"
    ? ({ kind: "superseded" } as const)
    : ({ kind: "cancelled" } as const);
}

export function runAppLifecycleInBackground(
  operation: "start" | "restart" | "rebuild",
  promise: Promise<void>,
): void {
  void promise.catch((error) => {
    console.error(`[app-run] Failed to ${operation} app:`, error);
  });
}

export function useRebuildAppAfterPnpmInstall() {
  const manager = useAppRunRemoteManager();

  return useCallback(
    (appId: number) =>
      manager.dispatch(appId, {
        type: "REBUILD",
        startedAt: Date.now(),
      }),
    [manager],
  );
}

/**
 * Hook to subscribe to app output events from the main process.
 * IMPORTANT: This hook should only be called ONCE in the app (in layout.tsx)
 * to avoid duplicate event subscriptions causing duplicate log entries.
 */
export function useAppOutputSubscription() {
  const { settings } = useSettings();
  const manager = useAppRunRemoteManager();
  const previewErrors = usePreviewErrorFacade();
  const packageWarnings = usePackageManagerWarningStore();
  const appId = useAtomValue(selectedAppIdAtom);
  const selectedAppIdRef = useRef(appId);
  const pnpmWarningSettingRef = useRef({
    hasSettings: Boolean(settings),
    showWarning: shouldShowPnpmMinimumReleaseAgeWarning(settings),
  });
  const syncErrorToastRef = useRef(
    new Map<number, { message: string; shownAt: number }>(),
  );

  useEffect(() => {
    selectedAppIdRef.current = appId;
  }, [appId]);

  useEffect(() => {
    pnpmWarningSettingRef.current = {
      hasSettings: Boolean(settings),
      showWarning: shouldShowPnpmMinimumReleaseAgeWarning(settings),
    };
  }, [
    settings,
    settings?.enablePnpmMinimumReleaseAgeWarning,
    settings?.hidePnpmMinimumReleaseAgeWarning,
  ]);

  // Runtime lifecycle producers route directly to the main actor. This
  // renderer listener owns only presentation effects and console buffering.
  const processAppOutput = useCallback(
    (output: AppOutput) => {
      if (output.type === "input-requested") {
        // A window only receives an isolated workspace's output while its
        // preview shows that workspace, so its prompts belong to this window.
        if (
          selectedAppIdRef.current !== output.appId &&
          !isWorkspaceRuntimeId(output.appId)
        ) {
          return null;
        }
        showInputRequest(output.message, async (response) => {
          try {
            await ipc.app.respondToAppInput({
              appId: output.appId,
              response,
            });
          } catch (error) {
            console.error("Failed to respond to app input:", error);
          }
        });
        return null;
      }

      if (output.type === "sync-error") {
        const previousToast = syncErrorToastRef.current.get(output.appId);
        const now = Date.now();

        if (
          selectedAppIdRef.current === output.appId &&
          (!previousToast ||
            previousToast.message !== output.message ||
            now - previousToast.shownAt >= CLOUD_SYNC_ERROR_TOAST_WINDOW_MS)
        ) {
          showError(output.message);
          syncErrorToastRef.current.set(output.appId, {
            message: output.message,
            shownAt: now,
          });
        }

        previewErrors.setSyncError(output.appId, output.message);
      }

      if (output.type === "sync-recovered") {
        syncErrorToastRef.current.delete(output.appId);
        previewErrors.clearSyncError(output.appId);
      }

      if (output.type === "app-exit") {
        return null;
      }

      if (
        output.type === "package-manager-warning" &&
        (output.warningKind === "pnpm-migration" ||
          (pnpmWarningSettingRef.current.hasSettings &&
            pnpmWarningSettingRef.current.showWarning))
      ) {
        packageWarnings.setWarning(output.appId, {
          kind: output.warningKind ?? "release-age",
          message: output.message,
        });
      }

      const logEntry = {
        level:
          output.type === "stderr" ||
          output.type === "client-error" ||
          output.type === "sync-error"
            ? ("error" as const)
            : ("info" as const),
        type: "server" as const,
        message: output.message,
        appId: output.appId,
        timestamp: output.timestamp ?? Date.now(),
        runtimeBoundary:
          output.runtimeBoundary ??
          (output.type === "agent-lifecycle-started"
            ? output.lifecycleOperation
            : undefined),
      };

      if (output.type === "client-error") {
        ipc.misc.addLog(logEntry);
      }

      return logEntry;
    },
    [packageWarnings, previewErrors],
  );

  useEffect(() => {
    const unsubscribe = ipc.events.misc.onAppOutput((output) => {
      const entry = processAppOutput(output);
      if (entry) {
        manager.previewConsole.append(output.appId, [entry]);
      }
    });

    return unsubscribe;
  }, [manager, processAppOutput]);

  useEffect(() => {
    const unsubscribe = ipc.events.misc.onAppOutputBatch((outputs) => {
      const entriesByAppId = new Map<
        number,
        NonNullable<ReturnType<typeof processAppOutput>>[]
      >();
      for (const output of outputs) {
        const entry = processAppOutput(output);
        if (entry) {
          const entries = entriesByAppId.get(output.appId) ?? [];
          entries.push(entry);
          entriesByAppId.set(output.appId, entries);
        }
      }

      for (const [appId, entries] of entriesByAppId) {
        manager.previewConsole.append(appId, entries);
      }
    });

    return unsubscribe;
  }, [manager, processAppOutput]);
}

/**
 * @param targetRuntimeId Runtime that default actions (restart, reload,
 *   loading state) address. The preview passes the selected chat's isolated
 *   workspace runtime; omitted, it is the selected app.
 */
export function useRunApp(targetRuntimeId?: number | null) {
  const manager = useAppRunRemoteManager();
  const packageWarnings = usePackageManagerWarningStore();
  const selectedAppId = useAtomValue(selectedAppIdAtom);
  const appId = targetRuntimeId === undefined ? selectedAppId : targetRuntimeId;
  const runState = useAppRunState(appId);
  const view = appId === null ? undefined : manager.getView(appId);
  const prepareMutationRequest = useCallback(
    (
      input: {
        readonly appId: number;
        readonly operation: AppRunOperationInput;
      },
      observedRevision: Parameters<AppRunRemoteManager["prepareRequest"]>[2],
    ) =>
      manager.prepareRequest(
        input.appId,
        input.operation,
        input.appId === appId ? observedRevision : undefined,
      ),
    [appId, manager],
  );
  const mutation = useMachineMutation<
    { readonly appId: number; readonly operation: AppRunOperationInput },
    AppRunAdmission,
    AppRunOperationOutcome,
    AppRunRefusal
  >({
    connection: view?.connection ?? "disconnected",
    snapshot: view?.snapshot ?? { kind: "unavailable" },
    request: prepareMutationRequest,
    classifyOutcome: classifyAppRunOutcome,
    requestOwnership: "parallel",
  });
  const mutateAppRunRef = useRef(mutation.mutate);
  mutateAppRunRef.current = mutation.mutate;
  const preparing = useSyncExternalStore(
    subscribePreparing,
    () => appId !== null && preparingRuntimes.has(appId),
  );
  const loading =
    preparing ||
    runState.phase === "starting" ||
    runState.phase === "stopping" ||
    mutation.admission.kind === "preparing" ||
    mutation.execution.kind === "running";

  const dispatchMutation = useCallback(
    async (targetAppId: number, operation: AppRunOperationInput) => {
      const settlement = await mutateAppRunRef.current({
        appId: targetAppId,
        operation,
      });
      await manager.applyPublicSettlement(targetAppId, operation, settlement);
    },
    [manager],
  );

  const runApp = useCallback(
    async (appId: number, { automatic = false } = {}) => {
      if (!automatic && !(await prepareWorkspacePreview(appId))) return;
      packageWarnings.clear(appId);
      return dispatchMutation(appId, {
        type: "START",
        startedAt: Date.now(),
      });
    },
    [dispatchMutation, packageWarnings],
  );

  const stopApp = useCallback(
    async (appId: number | null) => {
      if (appId === null) {
        return;
      }
      await dispatchMutation(appId, {
        type: "STOP",
        startedAt: Date.now(),
      });
    },
    [dispatchMutation],
  );

  const restartApp = useCallback(
    async ({
      appId: requestedAppId,
      removeNodeModules = false,
      recreateSandbox = false,
    }: {
      appId?: number;
      removeNodeModules?: boolean;
      recreateSandbox?: boolean;
    } = {}) => {
      const targetAppId = requestedAppId ?? appId;
      if (targetAppId === null) {
        return;
      }
      if (!(await prepareWorkspacePreview(targetAppId))) return;
      const warningBeforeRestart = packageWarnings.getSnapshot(targetAppId);
      await dispatchMutation(targetAppId, {
        type: "RESTART",
        startedAt: Date.now(),
        options: { removeNodeModules, recreateSandbox },
      });
      if (
        warningBeforeRestart !== undefined &&
        packageWarnings.getSnapshot(targetAppId) === warningBeforeRestart
      ) {
        packageWarnings.clear(targetAppId);
      }
    },
    [appId, dispatchMutation, packageWarnings],
  );

  const refreshAppIframe = useCallback(async () => {
    if (appId === null) {
      return;
    }
    manager.requestManualReload(appId);
  }, [appId, manager]);

  return {
    loading,
    runApp,
    stopApp,
    restartApp,
    refreshAppIframe,
  };
}
