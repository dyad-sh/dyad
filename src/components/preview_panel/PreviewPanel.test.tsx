import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PreviewPanel,
  resetPreviewAutoInstallGuardForTests,
} from "./PreviewPanel";

const mocks = vi.hoisted(() => ({
  cancelManagedNodeInstall: vi.fn(),
  installManagedNode: vi.fn(),
  nodeCheckFailed: false,
  managedNodeSupported: true,
  nodeVersion: "v22.14.0",
  openExternalUrl: vi.fn(),
  previewMode: "preview" as string,
  previewModeAtom: Symbol("previewModeAtom"),
  previewReloadToken: 0,
  recorderMountCount: 0,
  reloadRecorderPreview: null as (() => void) | null,
  previewNativeViewAppIdAtom: Symbol("previewNativeViewAppIdAtom"),
  previewNativeViewAppId: null as number | null,
  currentTestRunStateAtom: Symbol("currentTestRunStateAtom"),
  testRunPhase: "idle" as "idle" | "setup" | "running",
  setPreviewMode: vi.fn(),
  setPreviewNativeViewAppId: vi.fn(),
  refetchNodeStatus: vi.fn(),
  reloadEnvPath: vi.fn(),
  runApp: vi.fn(),
  previewIframeMounted: vi.fn(),
  previewIframeUnmounted: vi.fn(),
  /**
   * What `usePreviewRuntime` returns; null means the selected app's own
   * folder, resolved.
   */
  previewRuntime: null as {
    runtimeAppId: number | null;
    appId: number | null;
    resolved: boolean;
    isWorkspace: boolean;
    dormant?: boolean;
  } | null,
  attachInterest: vi.fn(),
  detachInterest: vi.fn(),
  useRunAppTarget: vi.fn(),
  selectAppForPreview: vi.fn(),
  preparePreview: vi.fn(),
  previewOpen: true,
  isPreviewOpenAtom: Symbol("isPreviewOpenAtom"),
  selectedAppIdAtom: Symbol("selectedAppIdAtom"),
  selectedAppId: 1,
  settings: {
    disablePreviewNodeAutoInstall: false,
  } as Record<string, unknown>,
  updateSettings: vi.fn(),
}));

vi.mock("jotai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("jotai")>()),
  useAtomValue: (atom: symbol) => {
    if (atom === mocks.previewModeAtom) {
      return mocks.previewMode;
    }
    if (atom === mocks.isPreviewOpenAtom) return mocks.previewOpen;
    if (atom === mocks.selectedAppIdAtom) {
      return mocks.selectedAppId;
    }
    if (atom === mocks.previewNativeViewAppIdAtom) {
      return mocks.previewNativeViewAppId;
    }
    if (atom === mocks.currentTestRunStateAtom) {
      return { phase: mocks.testRunPhase };
    }
    return undefined;
  },
  useSetAtom: (atom: symbol) => {
    if (atom === mocks.previewModeAtom) {
      return mocks.setPreviewMode;
    }
    if (atom === mocks.previewNativeViewAppIdAtom) {
      return mocks.setPreviewNativeViewAppId;
    }
    return vi.fn();
  },
}));

vi.mock("../../atoms/appAtoms", () => ({
  previewModeAtom: mocks.previewModeAtom,
  selectedAppIdAtom: mocks.selectedAppIdAtom,
}));

vi.mock("@/atoms/viewAtoms", () => ({
  isPreviewOpenAtom: mocks.isPreviewOpenAtom,
}));

vi.mock("@/atoms/previewAtoms", () => ({
  previewNativeViewAppIdAtom: mocks.previewNativeViewAppIdAtom,
}));

vi.mock("@/atoms/testRuntimeAtoms", () => ({
  currentTestRunStateAtom: mocks.currentTestRunStateAtom,
}));

// Which runtime the preview shows has its own suite (usePreviewRuntime.test);
// here it is the selected app's own folder unless a test sets
// `mocks.previewRuntime` (an isolated chat's workspace, or not yet known).
vi.mock("@/hooks/usePreviewRuntime", () => ({
  usePreviewRuntime: () =>
    mocks.previewRuntime ?? {
      runtimeAppId: mocks.selectedAppId,
      appId: mocks.selectedAppId,
      resolved: true,
      isWorkspace: false,
    },
}));

vi.mock("@/preview_console/hooks", () => ({
  useLatestConsoleEntry: () => undefined,
}));

vi.mock("@/hooks/useAppRun", () => ({
  // Reads the hoisted value rather than returning a constant: a test that bumps
  // the token needs the iframe key to actually change, or the remount it means
  // to exercise never happens and everything it asserts afterwards passes on a
  // component that was never re-created.
  usePreviewReloadToken: () => mocks.previewReloadToken,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: ({ mutationFn }: { mutationFn: () => Promise<void> }) => ({
    mutate: mutationFn,
  }),
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
  useQuery: () => ({
    data: {
      nodeDownloadUrl: "https://nodejs.org",
      nodeVersion: mocks.nodeVersion,
      pnpmVersion: "10.15.0",
      source: "system",
      nodePath: "node",
      managedNodeInstalled: false,
      managedNodeVersion: null,
      systemNodeTooOld: false,
      managedNodeSupported: mocks.managedNodeSupported,
    },
    isError: mocks.nodeCheckFailed,
    isLoading: false,
    refetch: mocks.refetchNodeStatus,
  }),
}));

vi.mock("@/ipc/types", () => ({
  ipc: {
    app: {
      selectAppForPreview: mocks.selectAppForPreview,
    },
    workspace: { preparePreview: mocks.preparePreview },
    system: {
      getNodejsStatus: vi.fn(),
      installManagedNode: mocks.installManagedNode,
      cancelManagedNodeInstall: mocks.cancelManagedNodeInstall,
      reloadEnvPath: mocks.reloadEnvPath,
      selectNodeFolder: vi.fn(),
      openExternalUrl: mocks.openExternalUrl,
    },
    windowInfrastructure: {
      attachInterest: mocks.attachInterest,
      detachInterest: mocks.detachInterest,
    },
    events: {
      system: {
        onManagedNodeInstallProgress: vi.fn(() => vi.fn()),
      },
    },
  },
}));

vi.mock("@/hooks/useRunApp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useRunApp")>()),
  useRunApp: (targetRuntimeId?: number | null) => {
    mocks.useRunAppTarget(targetRuntimeId);
    return {
      loading: false,
      runApp: mocks.runApp,
    };
  },
}));

vi.mock("@/hooks/useTestRecorder", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    useTestRecorder: ({ reloadPreview }: { reloadPreview: () => void }) => {
      mocks.reloadRecorderPreview = reloadPreview;
      const [instanceId] = React.useState(() => ++mocks.recorderMountCount);
      return { instanceId };
    },
  };
});

vi.mock("@/hooks/useLoadApp", () => ({
  useLoadApp: () => ({
    app: { id: mocks.selectedAppId },
  }),
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => ({
    settings: mocks.settings,
    updateSettings: mocks.updateSettings,
  }),
}));

vi.mock("@/hooks/useSupabase", () => ({
  useSupabase: () => ({ edgeLogsWarning: null }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("react-resizable-panels", () => ({
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div />,
}));

vi.mock("./PreviewIframe", () => ({
  PreviewIframe: ({
    recorder,
    runtimeAppId,
    isWorkspacePreview,
  }: {
    recorder: { instanceId: number };
    runtimeAppId: number | null;
    isWorkspacePreview: boolean;
  }) => {
    useEffect(() => {
      mocks.previewIframeMounted();
      return () => mocks.previewIframeUnmounted();
    }, []);
    return (
      <div
        data-testid="preview-iframe"
        data-recorder={recorder.instanceId}
        data-runtime-app-id={String(runtimeAppId)}
        data-workspace-preview={String(isWorkspacePreview)}
      >
        Preview iframe
      </div>
    );
  },
}));

vi.mock("./PreviewWebContentsView", () => ({
  PreviewWebContentsView: () => <div>Preview native view</div>,
}));

vi.mock("./PreviewToolbar", () => ({
  PreviewToolbar: () => null,
}));

// The panel only reaches the manager to put the preview back on the app root
// before a recording; standing it up needs the whole provider stack, and this
// suite is about the Node.js setup path and the iframe's remount identity.
vi.mock("@/preview_iframe/PreviewIframeProvider", () => ({
  usePreviewIframeManager: () => ({
    getSnapshot: () => ({ currentUrl: null }),
    send: () => {},
  }),
}));

// The real host reaches for the chat stream to send the assertion request; this
// suite is about the Node.js setup path and the iframe's remount identity.
vi.mock("./RecordingBannerHost", () => ({
  RecordingBannerHost: ({ recorder }: { recorder: { instanceId: number } }) => (
    <div
      data-testid="recording-banner-host"
      data-recorder={recorder.instanceId}
    >
      Recording banner host
    </div>
  ),
}));

vi.mock("./PackageManagerWarningBanner", () => ({
  PackageManagerWarningBanner: () => null,
}));

vi.mock("./NeonMigrationBanner", () => ({
  NeonMigrationBanner: () => null,
}));

vi.mock("./CodeView", () => ({
  CodeView: () => <div>Code view</div>,
}));

vi.mock("./ConfigurePanel", () => ({
  ConfigurePanel: () => <div>Configure panel</div>,
}));

vi.mock("./Console", () => ({
  Console: () => null,
}));

vi.mock("./PlanPanel", () => ({
  PlanPanel: () => <div>Plan panel</div>,
}));

vi.mock("./Problems", () => ({
  Problems: () => <div>Problems panel</div>,
}));

vi.mock("./PublishPanel", () => ({
  PublishPanel: () => <div>Publish panel</div>,
}));

vi.mock("./SecurityPanel", () => ({
  SecurityPanel: () => <div>Security panel</div>,
}));

describe("PreviewPanel", () => {
  beforeEach(() => {
    resetPreviewAutoInstallGuardForTests();
    mocks.nodeCheckFailed = false;
    mocks.cancelManagedNodeInstall.mockReset();
    mocks.installManagedNode.mockReset();
    mocks.managedNodeSupported = true;
    mocks.nodeVersion = "v22.14.0";
    mocks.openExternalUrl.mockReset();
    mocks.previewReloadToken = 0;
    mocks.recorderMountCount = 0;
    mocks.reloadRecorderPreview = null;
    mocks.refetchNodeStatus.mockReset();
    mocks.reloadEnvPath.mockReset();
    mocks.runApp.mockReset();
    mocks.runApp.mockResolvedValue(undefined);
    mocks.previewIframeMounted.mockReset();
    mocks.previewIframeUnmounted.mockReset();
    mocks.previewOpen = true;
    mocks.previewRuntime = null;
    mocks.attachInterest.mockReset();
    mocks.attachInterest.mockResolvedValue(undefined);
    mocks.detachInterest.mockReset();
    mocks.detachInterest.mockResolvedValue(undefined);
    mocks.useRunAppTarget.mockReset();
    mocks.previewMode = "preview";
    mocks.previewNativeViewAppId = null;
    mocks.testRunPhase = "idle";
    mocks.setPreviewMode.mockReset();
    mocks.setPreviewNativeViewAppId.mockReset();
    mocks.selectedAppId = 1;
    mocks.selectAppForPreview.mockReset();
    mocks.preparePreview.mockReset();
    mocks.settings = {
      disablePreviewNodeAutoInstall: false,
    };
    mocks.updateSettings.mockReset();
    mocks.installManagedNode.mockReturnValue(new Promise(() => {}));
    mocks.cancelManagedNodeInstall.mockResolvedValue(undefined);
    mocks.updateSettings.mockResolvedValue(undefined);
  });

  it("shows preview when Node is known to be installed even if the latest Node check failed", () => {
    mocks.nodeCheckFailed = true;

    render(<PreviewPanel />);

    expect(screen.getByText("Preview iframe")).toBeTruthy();
    expect(
      screen.queryByText("Install Node.js to see your preview"),
    ).toBeNull();
  });

  it("remounts the iframe when switching apps with the same reload token", () => {
    const { rerender } = render(<PreviewPanel />);
    expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(1);

    mocks.selectedAppId = 2;
    rerender(<PreviewPanel />);

    expect(mocks.previewIframeUnmounted).toHaveBeenCalledTimes(1);
    expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(2);
  });

  it("keeps the recorder coordinator mounted when the preview reloads", () => {
    const { rerender } = render(<PreviewPanel />);

    expect(screen.getByTestId("preview-iframe").dataset.recorder).toBe("1");
    expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(1);

    // A token-driven reload: the iframe is re-created, and the recorder that
    // owns the live session must not go with it.
    mocks.previewReloadToken = 1;
    rerender(<PreviewPanel />);

    expect(mocks.previewIframeUnmounted).toHaveBeenCalledTimes(1);
    expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("preview-iframe").dataset.recorder).toBe("1");
    expect(mocks.recorderMountCount).toBe(1);

    // And the recorder's own reload, which is the other way the iframe is
    // re-created — teardown reloads the preview to drop the test user's
    // in-memory session.
    act(() => mocks.reloadRecorderPreview?.());

    expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("preview-iframe").dataset.recorder).toBe("1");
    expect(mocks.recorderMountCount).toBe(1);
  });

  it("renders the native view while a test run drives it", () => {
    mocks.previewNativeViewAppId = 1;
    mocks.testRunPhase = "running";

    render(<PreviewPanel />);

    expect(screen.getByText("Preview native view")).toBeTruthy();
    expect(screen.queryByText("Preview iframe")).toBeNull();
    expect(mocks.setPreviewNativeViewAppId).not.toHaveBeenCalled();
  });

  it("keeps the iframe when no test run has requested the native view", () => {
    render(<PreviewPanel />);

    expect(screen.getByText("Preview iframe")).toBeTruthy();
    expect(screen.queryByText("Preview native view")).toBeNull();
  });

  it("closes the native view and shows the Tests panel once the run finishes", () => {
    mocks.previewNativeViewAppId = 1;
    mocks.testRunPhase = "running";

    const { rerender } = render(<PreviewPanel />);
    expect(mocks.setPreviewNativeViewAppId).not.toHaveBeenCalled();

    mocks.testRunPhase = "idle";
    rerender(<PreviewPanel />);

    expect(mocks.setPreviewNativeViewAppId).toHaveBeenCalledWith(null);
    expect(mocks.setPreviewMode).toHaveBeenCalledWith("tests");
  });

  it("closes the native view without stealing the user's place when they left the preview", () => {
    mocks.previewNativeViewAppId = 1;
    mocks.previewMode = "code";

    render(<PreviewPanel />);

    expect(mocks.setPreviewNativeViewAppId).toHaveBeenCalledWith(null);
    expect(mocks.setPreviewMode).not.toHaveBeenCalled();
  });

  it("keeps the iframe when another app's run owns the native view", () => {
    // The window holds one native view and it belongs to the app whose run
    // opened it. Without the owner check, selecting a second app mid-run would
    // show that app the *other* app's live test page.
    mocks.previewNativeViewAppId = 2;
    mocks.selectedAppId = 1;
    mocks.testRunPhase = "running";

    render(<PreviewPanel />);

    expect(screen.getByText("Preview iframe")).toBeTruthy();
    expect(screen.queryByText("Preview native view")).toBeNull();
  });

  it("leaves another app's native view alone when this app's run state goes idle", () => {
    // `testRunPhase` is the *selected* app's. Acting on it here would tear down
    // a view a different app's run is still driving, and drag that app's
    // preview to the Tests panel.
    mocks.previewNativeViewAppId = 2;
    mocks.selectedAppId = 1;
    mocks.testRunPhase = "running";

    const { rerender } = render(<PreviewPanel />);

    mocks.testRunPhase = "idle";
    rerender(<PreviewPanel />);

    expect(mocks.setPreviewNativeViewAppId).not.toHaveBeenCalled();
    expect(mocks.setPreviewMode).not.toHaveBeenCalled();
  });

  it("leaves an ordinary preview alone when a background test run finishes", () => {
    mocks.testRunPhase = "running";

    const { rerender } = render(<PreviewPanel />);
    mocks.testRunPhase = "idle";
    rerender(<PreviewPanel />);

    expect(mocks.setPreviewNativeViewAppId).not.toHaveBeenCalled();
    expect(mocks.setPreviewMode).not.toHaveBeenCalled();
  });

  it("still gates the native view behind the Node.js requirement", () => {
    mocks.settings = {
      disablePreviewNodeAutoInstall: true,
    };
    mocks.previewNativeViewAppId = 1;
    mocks.testRunPhase = "running";
    mocks.nodeVersion = "";

    render(<PreviewPanel />);

    expect(
      screen.getByText("Install Node.js to see your preview"),
    ).toBeTruthy();
    expect(screen.queryByText("Preview native view")).toBeNull();
  });

  it("auto-starts managed Node install and skips running the app when Node.js is missing", async () => {
    mocks.nodeVersion = "";

    render(<PreviewPanel />);

    expect(await screen.findByText("Installing Node.js")).toBeTruthy();
    expect(screen.getByText("Your app · localhost")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    await waitFor(() => {
      expect(mocks.installManagedNode).toHaveBeenCalledTimes(1);
    });
    expect(mocks.runApp).not.toHaveBeenCalled();
  });

  it("does not restart the auto-install when the setup card remounts", async () => {
    mocks.nodeVersion = "";

    const { unmount } = render(<PreviewPanel />);
    await waitFor(() => {
      expect(mocks.installManagedNode).toHaveBeenCalledTimes(1);
    });
    unmount();

    render(<PreviewPanel />);

    expect(
      await screen.findByText("Install Node.js to see your preview"),
    ).toBeTruthy();
    expect(mocks.installManagedNode).toHaveBeenCalledTimes(1);
  });

  it("persists opt-out when cancelling automatic managed Node install", async () => {
    mocks.nodeVersion = "";

    render(<PreviewPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(mocks.cancelManagedNodeInstall).toHaveBeenCalledTimes(1);
      expect(mocks.updateSettings).toHaveBeenCalledWith({
        disablePreviewNodeAutoInstall: true,
      });
    });
  });

  it("shows the manual install action when automatic install was disabled", () => {
    mocks.nodeVersion = "";
    mocks.settings = {
      disablePreviewNodeAutoInstall: true,
    };

    render(<PreviewPanel />);

    expect(
      screen.getByText("Install Node.js to see your preview"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Install Node\.js for me/ }),
    ).toBeTruthy();
    expect(mocks.installManagedNode).not.toHaveBeenCalled();
  });

  it("lets unsupported managed-runtime platforms reopen the manual download page while watching for Node.js", () => {
    mocks.nodeVersion = "";
    mocks.managedNodeSupported = false;

    render(<PreviewPanel />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Download Node.js from nodejs.org",
      }),
    );

    expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://nodejs.org");
    expect(
      screen.getByRole("button", { name: "Reopen nodejs.org download" }),
    ).toBeTruthy();
  });

  describe("isolated chat workspaces", () => {
    const WORKSPACE_RUNTIME_ID = 1_000_000_003;
    const workspaceRuntime = {
      runtimeAppId: WORKSPACE_RUNTIME_ID,
      appId: 1,
      resolved: true,
      isWorkspace: true,
    };

    it("starts nothing until the selected chat's runtime is known, then starts the workspace's", async () => {
      // The chat's workspace lookup is still in flight.
      mocks.previewRuntime = {
        runtimeAppId: null,
        appId: 1,
        resolved: false,
        isWorkspace: false,
      };
      const { rerender } = render(<PreviewPanel />);
      await act(async () => {
        await Promise.resolve();
      });
      // Starting the app's folder here would preview the wrong code for an
      // isolated chat.
      expect(mocks.selectAppForPreview).not.toHaveBeenCalled();
      expect(mocks.runApp).not.toHaveBeenCalled();
      expect(screen.getByTestId("preview-iframe").dataset.runtimeAppId).toBe(
        "null",
      );

      mocks.previewRuntime = workspaceRuntime;
      rerender(<PreviewPanel />);

      await waitFor(() =>
        expect(mocks.runApp).toHaveBeenCalledWith(WORKSPACE_RUNTIME_ID, {
          automatic: true,
        }),
      );
      expect(mocks.runApp).toHaveBeenCalledTimes(1);
      expect(mocks.selectAppForPreview).toHaveBeenCalledWith({
        appId: WORKSPACE_RUNTIME_ID,
        visible: true,
      });
      expect(mocks.selectAppForPreview).not.toHaveBeenCalledWith(
        expect.objectContaining({ appId: 1 }),
      );
      expect(mocks.useRunAppTarget).toHaveBeenLastCalledWith(
        WORKSPACE_RUNTIME_ID,
      );
    });

    it("keeps recording controls when switching to a dormant chat in the same app", () => {
      const view = render(<PreviewPanel />);
      const recorder = screen.getByTestId("preview-iframe").dataset.recorder;
      mocks.previewRuntime = { ...workspaceRuntime, dormant: true };
      view.rerender(<PreviewPanel />);
      expect(screen.queryByTestId("preview-iframe")).toBeNull();
      expect(screen.getByTestId("recording-banner-host").dataset.recorder).toBe(
        recorder,
      );
    });

    it("only restores an idle workspace after an explicit preview request", async () => {
      mocks.previewRuntime = { ...workspaceRuntime, dormant: true };
      render(<PreviewPanel />);
      const start = await screen.findByRole("button", {
        name: "preview.startWorkspacePreview",
      });
      await waitFor(() =>
        expect(mocks.selectAppForPreview).toHaveBeenCalledWith({
          appId: WORKSPACE_RUNTIME_ID,
          visible: false,
        }),
      );
      expect(mocks.runApp).not.toHaveBeenCalled();
      expect(mocks.preparePreview).not.toHaveBeenCalled();
      fireEvent.click(start);
      expect(mocks.preparePreview).toHaveBeenCalledWith({
        runtimeAppId: WORKSPACE_RUNTIME_ID,
      });
    });

    it("keeps a collapsed workspace selected without starting its server", async () => {
      mocks.previewRuntime = workspaceRuntime;
      mocks.previewOpen = false;
      render(<PreviewPanel />);
      await waitFor(() =>
        expect(mocks.selectAppForPreview).toHaveBeenCalledWith({
          appId: WORKSPACE_RUNTIME_ID,
          visible: false,
        }),
      );
      expect(mocks.runApp).not.toHaveBeenCalled();
      expect(mocks.preparePreview).not.toHaveBeenCalled();
    });

    it("keeps a workspace preview selected on another tab without starting it", async () => {
      mocks.previewRuntime = workspaceRuntime;
      mocks.previewMode = "code";
      const { rerender } = render(<PreviewPanel />);
      // Still protected from the ten-minute GC, but no longer deferring the
      // idle-hour cleanup, and never started while nobody can see it.
      await waitFor(() =>
        expect(mocks.selectAppForPreview).toHaveBeenCalledWith({
          appId: WORKSPACE_RUNTIME_ID,
          visible: false,
        }),
      );
      expect(mocks.runApp).not.toHaveBeenCalled();

      mocks.previewMode = "preview";
      rerender(<PreviewPanel />);
      await waitFor(() =>
        expect(mocks.runApp).toHaveBeenCalledWith(WORKSPACE_RUNTIME_ID, {
          automatic: true,
        }),
      );
      expect(mocks.selectAppForPreview).toHaveBeenLastCalledWith({
        appId: WORKSPACE_RUNTIME_ID,
        visible: true,
      });
    });

    it("asks for the workspace's output while it is shown and stops when it is not", async () => {
      mocks.previewRuntime = workspaceRuntime;
      const { rerender } = render(<PreviewPanel />);

      const interest = { kind: "app-output", appId: WORKSPACE_RUNTIME_ID };
      expect(mocks.attachInterest).toHaveBeenCalledTimes(1);
      expect(mocks.attachInterest).toHaveBeenCalledWith(interest);
      expect(mocks.detachInterest).not.toHaveBeenCalled();

      // Switching to a chat in the app's folder: the window already gets the
      // selected app's output, so only the workspace's interest is dropped.
      mocks.previewRuntime = null;
      rerender(<PreviewPanel />);

      expect(mocks.detachInterest).toHaveBeenCalledTimes(1);
      expect(mocks.detachInterest).toHaveBeenCalledWith(interest);
      expect(mocks.attachInterest).toHaveBeenCalledTimes(1);
    });

    it("never asks for extra output for the app's own folder", () => {
      render(<PreviewPanel />);

      expect(mocks.attachInterest).not.toHaveBeenCalled();
    });

    it("shows the workspace's runtime in the iframe", () => {
      mocks.previewRuntime = workspaceRuntime;
      render(<PreviewPanel />);

      const iframe = screen.getByTestId("preview-iframe");
      expect(iframe.dataset.runtimeAppId).toBe(String(WORKSPACE_RUNTIME_ID));
      expect(iframe.dataset.workspacePreview).toBe("true");
    });

    it("remounts the iframe when switching from the app's folder to a workspace", () => {
      const { rerender } = render(<PreviewPanel />);
      expect(
        screen.getByTestId("preview-iframe").dataset.workspacePreview,
      ).toBe("false");

      mocks.previewRuntime = workspaceRuntime;
      rerender(<PreviewPanel />);

      expect(mocks.previewIframeUnmounted).toHaveBeenCalledTimes(1);
      expect(mocks.previewIframeMounted).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("preview-iframe").dataset.runtimeAppId).toBe(
        String(WORKSPACE_RUNTIME_ID),
      );
    });
  });
});
