import { getAppPreviewHostname } from "../../../shared/preview_hostname";
import { usePreviewRuntime } from "@/hooks/usePreviewRuntime";
import { useAtomValue, useSetAtom } from "jotai";
import { previewModeAtom, selectedAppIdAtom } from "../../atoms/appAtoms";
import { previewNativeViewAppIdAtom } from "@/atoms/previewAtoms";
import { currentTestRunStateAtom } from "@/atoms/testRuntimeAtoms";
import { usePreviewReloadToken } from "@/hooks/useAppRun";
import { usePreviewIframeManager } from "@/preview_iframe/PreviewIframeProvider";

import { CodeView } from "./CodeView";
import { PreviewIframe } from "./PreviewIframe";
import { PreviewWebContentsView } from "./PreviewWebContentsView";
import { PreviewToolbar } from "./PreviewToolbar";
import { Problems } from "./Problems";
import { ConfigurePanel } from "./ConfigurePanel";
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Download,
  FolderOpen,
  Globe,
  Loader2,
  Logs,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PanelGroup, Panel, PanelResizeHandle } from "react-resizable-panels";
import { Console } from "./Console";
import { runAppLifecycleInBackground, useRunApp } from "@/hooks/useRunApp";
import { PublishPanel } from "./PublishPanel";
import { SecurityPanel } from "./SecurityPanel";
import { TestsPanel } from "./TestsPanel";
import { PlanPanel } from "./PlanPanel";
import { PackageManagerWarningBanner } from "./PackageManagerWarningBanner";
import { NeonMigrationBanner } from "./NeonMigrationBanner";
import { SupabaseFunctionUpdateBanner } from "./SupabaseFunctionUpdateBanner";
import { useSupabase } from "@/hooks/useSupabase";
import { useTranslation } from "react-i18next";
import { ipc } from "@/ipc/types";
import { useLoadApp } from "@/hooks/useLoadApp";
import { useMutation, useQuery } from "@tanstack/react-query";
import { isPreviewOpenAtom } from "@/atoms/viewAtoms";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "@/components/ui/button";
import { useSettings } from "@/hooks/useSettings";
import { showError } from "@/lib/toast";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { useLatestConsoleEntry } from "@/preview_console/hooks";
import { useTestRecorder } from "@/hooks/useTestRecorder";
import { RecordingBannerHost } from "./RecordingBannerHost";

interface ConsoleHeaderProps {
  isOpen: boolean;
  onToggle: () => void;
  latestMessage?: string;
}

/**
 * The recorder's state and IPC subscriptions, hoisted out of the preview tab.
 *
 * A recording session lives in the main process and holds the app's lock; the
 * hook that can end it, and the `recording:*` subscriptions that keep the bar
 * truthful, only exist while this is mounted. Mounted inside the preview tab it
 * would be torn down by a trip to Code or Problems — stopping a recording in
 * progress, and missing the `draft-consumed` event that retires a review.
 */
function useHoistedRecorder() {
  // The recorder handshake must outlive PreviewIframe's keyed remount. Neon
  // isolation restarts the dev server, which bumps reloadKey while
  // startRecording is awaiting the iframe's authentication acknowledgement.
  const [recorderReloadKey, setRecorderReloadKey] = useState(0);
  const reloadPreview = useCallback(
    () => setRecorderReloadKey((current) => current + 1),
    [],
  );
  const previewIframeManager = usePreviewIframeManager();
  // Through the machine, so the preview toolbar's route and the recorder agree
  // on where the session starts. A no-op when the preview is already there,
  // rather than a duplicate history entry.
  const navigatePreview = useCallback(
    (appId: number, url: string) => {
      if (previewIframeManager.getSnapshot(appId).currentUrl === url) return;
      previewIframeManager.send(appId, { type: "NAVIGATE", path: url });
    },
    [previewIframeManager],
  );
  const recorder = useTestRecorder({ reloadPreview, navigatePreview });
  return { recorder, recorderReloadKey };
}

// Console header component
const ConsoleHeader = ({
  isOpen,
  onToggle,
  latestMessage,
}: ConsoleHeaderProps) => {
  const { t } = useTranslation("home");
  return (
    <div
      onClick={onToggle}
      className="flex items-start gap-2 px-4 py-1.5 border-t border-border cursor-pointer hover:bg-[var(--background-darkest)] transition-colors"
    >
      <Logs size={16} className="mt-0.5" />
      <div className="flex flex-col">
        <span className="text-sm font-medium">
          {t("preview.systemMessages")}
        </span>
        {!isOpen && latestMessage && (
          <span className="text-xs text-gray-500 truncate max-w-[200px] md:max-w-[400px]">
            {latestMessage}
          </span>
        )}
      </div>
      <div className="flex-1" />
      {isOpen ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
    </div>
  );
};

function DormantPreview({
  runtimeAppId,
  appId,
}: {
  runtimeAppId: number;
  appId: number;
}) {
  const { t } = useTranslation("home");
  const client = useQueryClient();
  const restore = useMutation({
    networkMode: "always",
    mutationFn: () => ipc.workspace.preparePreview({ runtimeAppId }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: queryKeys.workspaces.byApp({ appId }),
      }),
    onError: (error) => showError(error),
  });
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="max-w-sm text-sm text-muted-foreground">
        {t("preview.idleWorkspace")}
      </p>
      <Button disabled={restore.isPending} onClick={() => restore.mutate()}>
        {restore.isPending && <Loader2 className="animate-spin" />}
        {t("preview.startWorkspacePreview")}
      </Button>
    </div>
  );
}

// Main PreviewPanel component
export function PreviewPanel() {
  const previewMode = useAtomValue(previewModeAtom);
  const selectedAppId = useAtomValue(selectedAppIdAtom);
  const [isConsoleOpen, setIsConsoleOpen] = useState(false);
  // The preview follows the selected chat's workspace; app-level panels
  // (code, configure, publish, tests) stay keyed by the app. While a test run
  // drives the native view, the runtime is the app's own (the run's target),
  // so starting, loading, and reloads below address what that view shows.
  const previewRuntime = usePreviewRuntime();
  const runtimeAppId = previewRuntime.runtimeAppId;
  const { runApp, loading } = useRunApp(runtimeAppId);
  const { app } = useLoadApp(selectedAppId);
  const { settings, updateSettings } = useSettings();
  const queryClient = useQueryClient();
  const key = usePreviewReloadToken(runtimeAppId);
  const latestConsoleEntry = useLatestConsoleEntry(runtimeAppId);
  // Above the previewMode switch below, so a tab change doesn't end a recording
  // or drop the events that keep the review bar honest.
  const { recorder, recorderReloadKey } = useHoistedRecorder();
  // Only a preview-driven test run turns this on; there is no user-facing way
  // to enter the native view.
  const nativeViewAppId = useAtomValue(previewNativeViewAppIdAtom);
  const setPreviewNativeViewAppId = useSetAtom(previewNativeViewAppIdAtom);
  // The native view belongs to the app whose run opened it. Another app's
  // preview must keep using the iframe, and its idle run state must not be
  // mistaken for this run having finished.
  const useNativePreview =
    nativeViewAppId !== null && nativeViewAppId === selectedAppId;
  const setPreviewMode = useSetAtom(previewModeAtom);
  const testRunPhase = useAtomValue(currentTestRunStateAtom).phase;
  const {
    data: nodeSystemInfo,
    isLoading: isCheckingNode,
    isError: nodeCheckFailed,
    refetch: refetchNodeStatus,
  } = useQuery({
    queryKey: queryKeys.system.nodejsStatus,
    queryFn: () => ipc.system.getNodejsStatus(),
    enabled: selectedAppId !== null,
  });
  const nodeVersion = nodeSystemInfo?.nodeVersion;
  const isNodeMissing =
    selectedAppId !== null &&
    previewMode === "preview" &&
    !isCheckingNode &&
    !nodeVersion;

  const latestMessage = latestConsoleEntry?.message;

  // The native view exists only to give a test run a real page to drive, so
  // close it as soon as no run is in flight and hand the user back to the Tests
  // panel with the results. Stated as "flag on, run not running" rather than as
  // a transition, so it also cleans up a run that ended while this panel was
  // unmounted — otherwise returning to the Preview tab would reopen a dead test
  // view. Users who already navigated elsewhere keep their place; clearing the
  // flag is enough for them.
  //
  // Gated on the view's *owning* app, not just any selected app: `testRunPhase`
  // is the selected app's, so without this, selecting a second app mid-run
  // would read its idle phase, tear down the live view, and drag that app's
  // preview to the Tests panel.
  useEffect(() => {
    if (!useNativePreview || testRunPhase !== "idle") return;
    setPreviewNativeViewAppId(null);
    if (previewMode === "preview") {
      setPreviewMode("tests");
    }
  }, [
    useNativePreview,
    testRunPhase,
    previewMode,
    setPreviewNativeViewAppId,
    setPreviewMode,
  ]);

  // Notify backend about app selection changes (for garbage collection tracking)
  const notifyAppSelected = useCallback(
    async (appId: number | null, visible = true) => {
      try {
        await ipc.app.selectAppForPreview(
          appId === null ? { appId } : { appId, visible },
        );
      } catch (error) {
        console.error("Failed to notify app selection:", error);
      }
    },
    [],
  );

  const { edgeLogsWarning } = useSupabase({
    // A self-hosted instance's function logs are read over SSH, so there are
    // none without it.
    edgeLogsProjectId:
      app?.supabaseSelfHosted && !app.supabaseSelfHosted.ssh
        ? null
        : app?.supabaseProjectId,
    edgeLogsOrganizationSlug: app?.supabaseOrganizationSlug,
    edgeLogsAppId: app?.id,
    edgeLogsSelfHosted: !!app?.supabaseSelfHosted,
  });

  // An isolated workspace's preview reports output under its runtime id,
  // which the window must ask for in addition to the selected app's.
  useEffect(() => {
    if (!previewRuntime.isWorkspace || runtimeAppId === null) return;
    const interest = { kind: "app-output" as const, appId: runtimeAppId };
    void ipc.windowInfrastructure
      .attachInterest(interest)
      .catch((error) =>
        console.error("Failed to attach workspace preview output", error),
      );
    return () => {
      void ipc.windowInfrastructure
        .detachInterest(interest)
        .catch((error) =>
          console.error("Failed to detach workspace preview output", error),
        );
    };
  }, [previewRuntime.isWorkspace, runtimeAppId]);

  const previewRuntimeResolved = previewRuntime.resolved;
  const previewOpen = useAtomValue(isPreviewOpenAtom);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);
  // The panel stays mounted even when collapsed or showing another tab.
  const workspacePreviewHidden =
    previewRuntime.isWorkspace &&
    (previewRuntime.dormant ||
      !previewOpen ||
      previewMode !== "preview" ||
      !visible);
  useEffect(() => {
    let cancelled = false;

    const handleAppSelection = async () => {
      // Wait until the selected chat's workspace is known so switching to an
      // isolated chat never starts the app's main-folder preview by mistake.
      if (!previewRuntimeResolved) return;

      // Notify backend which runtime is currently shown (for GC tracking).
      // A selected runtime is protected from the ten-minute GC on every tab;
      // only a visible one also defers the idle-hour workspace cleanup.
      await notifyAppSelected(runtimeAppId, !workspacePreviewHidden);

      // If the effect was cleaned up while awaiting, don't proceed. A hidden
      // or dormant workspace is never started, or restored, automatically.
      if (cancelled || workspacePreviewHidden) return;

      // Start the app if it's selected
      // The backend will handle the case where the app is already running
      if (runtimeAppId !== null) {
        if (!nodeVersion) {
          return;
        }

        console.debug(
          "Running app (will start if not already running)",
          runtimeAppId,
        );
        runAppLifecycleInBackground(
          "start",
          runApp(runtimeAppId, { automatic: true }),
        );
      }
    };

    handleAppSelection();

    return () => {
      cancelled = true;
      // Notify backend that no app is being previewed so GC can reclaim idle apps
      notifyAppSelected(null);
    };
    // Note: We no longer stop apps when switching. The backend garbage collector
    // will stop apps that haven't been viewed in 10 minutes.
    // Apps are only stopped explicitly when:
    // 1. User manually stops them
    // 2. App is deleted
    // 3. Garbage collector determines they've been idle too long
  }, [
    runtimeAppId,
    previewRuntimeResolved,
    workspacePreviewHidden,
    runApp,
    notifyAppSelected,
    nodeVersion,
  ]);

  // Note: We no longer stop all apps on unmount. The garbage collector
  // will handle cleanup of idle apps, and users may want apps to keep
  // running in the background.

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-hidden">
        <PanelGroup direction="vertical">
          <Panel id="content" minSize={30}>
            <div className="flex h-full flex-col">
              <PreviewToolbar />
              <PackageManagerWarningBanner />
              <NeonMigrationBanner />
              <SupabaseFunctionUpdateBanner />
              {/* A session holds the app's lock and its isolated database no
                  matter which tab is showing, and this bar is the only thing
                  that says so and the only place it can be stopped — so it is
                  mounted here, outside the tab switch, rather than inside one
                  tab. The preview is the exception: PreviewIframe renders this
                  same host under its browser header, so the bar sits below the
                  preview toolbar instead of shoving it down. That branch only
                  renders once Node is present, hence the second condition —
                  otherwise the bar would vanish on the tab it started on. */}
              {(previewMode !== "preview" || isNodeMissing) && (
                <RecordingBannerHost recorder={recorder} />
              )}
              <div className="flex-1 overflow-y-auto">
                {isNodeMissing ? (
                  <PreviewNodeRequirement
                    appName={app?.name}
                    nodeDownloadUrl={nodeSystemInfo?.nodeDownloadUrl}
                    managedNodeSupported={
                      nodeSystemInfo?.managedNodeSupported ?? false
                    }
                    autoInstallManagedNode={
                      !!settings &&
                      !settings.disablePreviewNodeAutoInstall &&
                      (nodeSystemInfo?.managedNodeSupported ?? false)
                    }
                    isCheckFailed={nodeCheckFailed}
                    onCheckAgain={async () => {
                      await ipc.system.reloadEnvPath();
                      await refetchNodeStatus();
                    }}
                    onInstallManagedNode={async () => {
                      await ipc.system.installManagedNode();
                      await ipc.system.reloadEnvPath();
                      await queryClient.invalidateQueries({
                        queryKey: queryKeys.settings.user,
                      });
                      await refetchNodeStatus();
                    }}
                    onCancelManagedNodeInstall={async () => {
                      await ipc.system.cancelManagedNodeInstall();
                      await updateSettings({
                        disablePreviewNodeAutoInstall: true,
                      });
                    }}
                    onSelectNodeFolder={async () => {
                      const result = await ipc.system.selectNodeFolder();
                      if (result.path) {
                        await updateSettings({ customNodePath: result.path });
                        await ipc.system.reloadEnvPath();
                        await refetchNodeStatus();
                      } else if (
                        result.path === null &&
                        result.canceled === false
                      ) {
                        showError(
                          `Could not find Node.js at the path "${result.selectedPath}"`,
                        );
                      }
                    }}
                  />
                ) : previewMode === "preview" ? (
                  previewRuntime.dormant &&
                  runtimeAppId !== null &&
                  selectedAppId !== null ? (
                    <DormantPreview
                      key={runtimeAppId}
                      runtimeAppId={runtimeAppId}
                      appId={selectedAppId}
                    />
                  ) : useNativePreview ? (
                    <PreviewWebContentsView
                      key={`${selectedAppId}-${key}`}
                      loading={loading}
                    />
                  ) : (
                    <PreviewIframe
                      key={`${runtimeAppId}-${key}:${recorderReloadKey}`}
                      loading={loading}
                      recorder={recorder}
                      runtimeAppId={runtimeAppId}
                      isWorkspacePreview={previewRuntime.isWorkspace}
                    />
                  )
                ) : previewMode === "code" ? (
                  <CodeView loading={loading} app={app ?? null} />
                ) : previewMode === "configure" ? (
                  <ConfigurePanel />
                ) : previewMode === "publish" ? (
                  <PublishPanel />
                ) : previewMode === "security" ? (
                  <SecurityPanel />
                ) : previewMode === "tests" ? (
                  <TestsPanel />
                ) : previewMode === "plan" ? (
                  <PlanPanel />
                ) : (
                  <Problems />
                )}
              </div>
            </div>
          </Panel>
          {isConsoleOpen && (
            <>
              <PanelResizeHandle className="h-1 bg-border hover:bg-gray-400 transition-colors cursor-row-resize" />
              <Panel id="console" minSize={10} defaultSize={30}>
                <div className="flex flex-col h-full">
                  <ConsoleHeader
                    isOpen={true}
                    onToggle={() => setIsConsoleOpen(false)}
                    latestMessage={latestMessage}
                  />
                  <Console
                    supabaseProjectId={app?.supabaseProjectId}
                    supabaseOrganizationSlug={app?.supabaseOrganizationSlug}
                    edgeLogsWarning={edgeLogsWarning}
                  />
                </div>
              </Panel>
            </>
          )}
        </PanelGroup>
      </div>
      {!isConsoleOpen && (
        <ConsoleHeader
          isOpen={false}
          onToggle={() => setIsConsoleOpen(true)}
          latestMessage={latestMessage}
        />
      )}
    </div>
  );
}

const NODE_POLL_INTERVAL_MS = 4000;

function isManagedNodeInstallCancelError(error: unknown) {
  return (
    error instanceof DyadError && error.kind === DyadErrorKind.UserCancelled
  );
}

// Module-scoped so a remount of the setup card (e.g. switching preview tabs)
// does not silently restart an install the user already saw fail or cancel.
let autoInstallAttempted = false;

export function resetPreviewAutoInstallGuardForTests() {
  autoInstallAttempted = false;
}

function PreviewNodeRequirement({
  appName,
  nodeDownloadUrl,
  managedNodeSupported,
  autoInstallManagedNode,
  isCheckFailed,
  onCheckAgain,
  onInstallManagedNode,
  onCancelManagedNodeInstall,
  onSelectNodeFolder,
}: {
  appName?: string;
  nodeDownloadUrl?: string;
  managedNodeSupported: boolean;
  autoInstallManagedNode: boolean;
  isCheckFailed: boolean;
  onCheckAgain: () => Promise<void>;
  onInstallManagedNode: () => Promise<void>;
  onCancelManagedNodeInstall: () => Promise<void>;
  onSelectNodeFolder: () => Promise<void>;
}) {
  const selectedAppId = useAtomValue(selectedAppIdAtom);
  const { settings } = useSettings();
  const [isCheckingAgain, setIsCheckingAgain] = useState(false);
  const [isInstallingManagedNode, setIsInstallingManagedNode] = useState(false);
  const [isCancellingManagedNode, setIsCancellingManagedNode] = useState(false);
  const [installProgress, setInstallProgress] = useState(0);
  const [installPhase, setInstallPhase] = useState<string>("starting");
  const [isSelectingNodeFolder, setIsSelectingNodeFolder] = useState(false);
  const [hasOpenedInstaller, setHasOpenedInstaller] = useState(false);

  useEffect(() => {
    return ipc.events.system.onManagedNodeInstallProgress((progress) => {
      setInstallProgress(progress.percent);
      setInstallPhase(progress.phase);
    });
  }, []);

  // Quietly re-check for Node.js while this state is visible so the preview
  // starts on its own the moment the installer finishes — no click required.
  const checkAgainRef = useRef(onCheckAgain);
  checkAgainRef.current = onCheckAgain;
  const isPollInFlightRef = useRef(false);
  useEffect(() => {
    const id = window.setInterval(() => {
      if (isPollInFlightRef.current) {
        return;
      }
      isPollInFlightRef.current = true;
      void checkAgainRef
        .current()
        .catch(() => {})
        .finally(() => {
          isPollInFlightRef.current = false;
        });
    }, NODE_POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, []);

  const handleInstallNode = () => {
    if (nodeDownloadUrl) {
      void ipc.system.openExternalUrl(nodeDownloadUrl);
      setHasOpenedInstaller(true);
    }
  };

  const handleInstallManagedNode = useCallback(async () => {
    setIsInstallingManagedNode(true);
    setInstallProgress(0);
    setInstallPhase("starting");
    try {
      await onInstallManagedNode();
    } catch (error: any) {
      if (isManagedNodeInstallCancelError(error)) {
        return;
      }
      showError(error.message ?? "Failed to install Dyad-managed Node.js");
    } finally {
      setIsInstallingManagedNode(false);
    }
  }, [onInstallManagedNode]);

  useEffect(() => {
    if (!autoInstallManagedNode || autoInstallAttempted) {
      return;
    }
    autoInstallAttempted = true;
    void handleInstallManagedNode();
  }, [autoInstallManagedNode, handleInstallManagedNode]);

  const handleCancelManagedNodeInstall = async () => {
    setIsCancellingManagedNode(true);
    try {
      await onCancelManagedNodeInstall();
    } catch (error: any) {
      showError(error.message ?? "Failed to cancel Node.js install");
    } finally {
      setIsInstallingManagedNode(false);
      setIsCancellingManagedNode(false);
    }
  };

  const handleCheckAgain = async () => {
    setIsCheckingAgain(true);
    try {
      await onCheckAgain();
    } finally {
      setIsCheckingAgain(false);
    }
  };

  const handleSelectNodeFolder = async () => {
    setIsSelectingNodeFolder(true);
    try {
      await onSelectNodeFolder();
    } catch (error) {
      showError("Error setting Node.js path:" + error);
    } finally {
      setIsSelectingNodeFolder(false);
    }
  };

  return (
    <div className="flex min-h-full bg-(--background-lighter) p-4 sm:p-6">
      <div className="relative flex min-h-[26rem] w-full flex-col overflow-hidden rounded-xl border border-border bg-background shadow-sm">
        {/* Browser chrome: this panel IS their site's window, one step early */}
        <div className="flex items-center gap-3 border-b border-border bg-(--background-lighter) px-4 py-2.5">
          <div className="flex gap-1.5" aria-hidden="true">
            <span className="size-2.5 rounded-full bg-red-400/70 dark:bg-red-400/50" />
            <span className="size-2.5 rounded-full bg-amber-400/70 dark:bg-amber-400/50" />
            <span className="size-2.5 rounded-full bg-green-400/70 dark:bg-green-400/50" />
          </div>
          <div className="mx-auto flex h-7 w-full min-w-0 max-w-xs items-center justify-center gap-1.5 rounded-full bg-(--background-darker)/70 px-3">
            <Globe className="size-3 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs text-muted-foreground">
              {appName ?? "Your app"}
              {selectedAppId
                ? ` · ${settings?.enableAppPreviewDomains ? getAppPreviewHostname(selectedAppId) : "localhost"}`
                : ""}
            </span>
          </div>
          <div className="w-13 shrink-0" aria-hidden="true" />
        </div>

        <div className="relative flex-1 overflow-hidden">
          {/* Setup card, centered in the waiting browser window */}
          <div className="absolute inset-0 flex items-center justify-center overflow-y-auto p-4">
            <div className="w-full max-w-sm rounded-xl border border-border bg-(--background-lightest) p-5 text-center shadow-lg">
              {isInstallingManagedNode ? (
                <>
                  <h3 className="text-lg font-semibold tracking-tight text-foreground">
                    Installing Node.js
                  </h3>
                  <p className="mt-2 text-sm leading-6 text-foreground/80">
                    Dyad is setting up a private Node.js runtime for previews.
                  </p>
                  <div className="mt-4">
                    <div className="h-2 overflow-hidden rounded-full bg-(--background-darker)">
                      <div
                        className="h-full rounded-full bg-primary transition-[width]"
                        style={{ width: `${installProgress}%` }}
                      />
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {installPhase} {installProgress}%
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-4 h-8 w-full cursor-pointer text-[13px] font-medium text-muted-foreground hover:text-foreground"
                    onClick={handleCancelManagedNodeInstall}
                    disabled={isCancellingManagedNode}
                  >
                    {isCancellingManagedNode && (
                      <Loader2 className="size-3.5 animate-spin" />
                    )}
                    Cancel
                  </Button>
                </>
              ) : hasOpenedInstaller ? (
                <>
                  <h3 className="text-lg font-semibold tracking-tight text-foreground">
                    Finish the Node.js install
                  </h3>
                  <ol className="mx-auto mt-3 max-w-xs space-y-1.5 text-left text-sm leading-6 text-foreground/80">
                    <li>1. Open the installer you just downloaded.</li>
                    <li>2. Click through with the default settings.</li>
                  </ol>
                  {/* Live watching status while polling for the install */}
                  <div className="mt-4 flex items-center justify-center gap-2.5 rounded-lg bg-(--background-lighter) px-3 py-2.5">
                    <span
                      className="relative flex size-2 shrink-0"
                      aria-hidden="true"
                    >
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/50 [animation-duration:2.5s] motion-reduce:animate-none" />
                      <span className="relative inline-flex size-2 rounded-full bg-primary" />
                    </span>
                    <p className="text-left text-xs leading-5 text-foreground/80">
                      Watching for Node.js…
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <h3 className="text-lg font-semibold tracking-tight text-foreground">
                    Install Node.js to see your preview
                  </h3>
                  <p className="mt-2 text-sm leading-6 text-foreground/80">
                    The free engine that runs your app on this computer. About
                    two minutes to install.
                  </p>
                  {managedNodeSupported ? (
                    <Button
                      className="mt-4 h-10 w-full cursor-pointer"
                      onClick={handleInstallManagedNode}
                    >
                      <Download className="size-4" />
                      Install Node.js for me (~30 MB)
                    </Button>
                  ) : (
                    <Button
                      className="mt-4 h-10 w-full cursor-pointer"
                      onClick={handleInstallNode}
                      disabled={!nodeDownloadUrl}
                    >
                      <Download className="size-4" />
                      Download Node.js from nodejs.org
                    </Button>
                  )}
                </>
              )}

              {isCheckFailed && (
                <p className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-left text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                  <AlertCircle className="mr-1.5 inline size-3.5 align-[-2px]" />
                  Dyad couldn't check for Node.js. It will keep trying.
                </p>
              )}

              <div className="mt-4 flex items-center gap-1 border-t border-border pt-3">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 flex-1 cursor-pointer text-[13px] font-medium text-muted-foreground hover:text-foreground"
                  onClick={handleSelectNodeFolder}
                  disabled={isSelectingNodeFolder || isInstallingManagedNode}
                >
                  {isSelectingNodeFolder ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <FolderOpen className="size-3.5" />
                  )}
                  I already have Node.js
                </Button>
                <div
                  className="h-4 w-px shrink-0 bg-border"
                  aria-hidden="true"
                />
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 flex-1 cursor-pointer text-[13px] font-medium text-muted-foreground hover:text-foreground"
                  onClick={handleCheckAgain}
                  disabled={isCheckingAgain || isInstallingManagedNode}
                >
                  {isCheckingAgain ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3.5" />
                  )}
                  Check now
                </Button>
              </div>

              <div className="mt-2 flex items-center justify-center text-xs">
                {nodeDownloadUrl &&
                  (managedNodeSupported || hasOpenedInstaller) && (
                    <button
                      type="button"
                      onClick={handleInstallNode}
                      disabled={isInstallingManagedNode}
                      className="cursor-pointer font-medium text-muted-foreground transition-colors hover:text-primary hover:underline"
                    >
                      {hasOpenedInstaller
                        ? "Reopen nodejs.org download"
                        : "Download from nodejs.org instead"}
                    </button>
                  )}
              </div>

              <p className="mt-3 text-xs leading-5 text-muted-foreground">
                You can install Node.js while your app is building.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
