import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  destroyCloudSandboxMock,
  stopCloudSandboxFileSyncMock,
  unregisterRunningCloudSandboxMock,
  killProcessTreeSyncMock,
  endRecordingForAppMock,
  treeKillMock,
  probePortMock,
} = vi.hoisted(() => ({
  destroyCloudSandboxMock: vi.fn(),
  stopCloudSandboxFileSyncMock: vi.fn(),
  unregisterRunningCloudSandboxMock: vi.fn(),
  killProcessTreeSyncMock: vi.fn(),
  endRecordingForAppMock: vi.fn(),
  treeKillMock: vi.fn(),
  probePortMock: vi.fn(),
}));

vi.mock("./probe_port", () => ({ probePort: probePortMock }));

// The fake processes below carry made-up PIDs. Unmocked, `killProcess` would
// signal whatever real process happens to hold that PID on the host.
vi.mock("tree-kill", () => ({
  default: (pid: number, signal: string, callback?: (err?: Error) => void) => {
    treeKillMock(pid, signal);
    callback?.(treeKillMock.mock.results.at(-1)?.value);
  },
}));

vi.mock("./cloud_sandbox_provider", () => ({
  destroyCloudSandbox: destroyCloudSandboxMock,
  stopCloudSandboxFileSync: stopCloudSandboxFileSyncMock,
  unregisterRunningCloudSandbox: unregisterRunningCloudSandboxMock,
}));

vi.mock("./kill_process_tree_sync", () => ({
  killProcessTreeSync: killProcessTreeSyncMock,
}));

vi.mock("../services/recording_registry", () => ({
  endRecordingForApp: endRecordingForAppMock,
}));

import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import type { ChildProcess } from "node:child_process";

import { DyadErrorKind } from "@/errors/dyad_error";
import { getAppPort } from "../../../shared/ports";
import {
  forceKillProcessTree,
  forgetServedPorts,
  getRunningAppProcessPids,
  getServedPorts,
  recordServedUrl,
  setCurrentlySelectedAppId,
  isPreviewSelected,
  isPreviewVisible,
  removeAppIfCurrentProcess,
  runningApps,
  stopAppByInfo,
  stopAllAppsSync,
  type RunningAppInfo,
} from "./process_manager";

it("protects each window's preview until it switches, navigates or closes", () => {
  const first = Object.assign(new EventEmitter(), {
    id: 4,
  }) as unknown as WebContents;
  const second = Object.assign(new EventEmitter(), {
    id: 5,
  }) as unknown as WebContents;
  setCurrentlySelectedAppId(1_000_000_001, first);
  setCurrentlySelectedAppId(1_000_000_002, second);
  expect(isPreviewSelected(1_000_000_001)).toBe(true);
  setCurrentlySelectedAppId(null, second);
  expect(isPreviewSelected(1_000_000_002)).toBe(false);
  expect(isPreviewSelected(1_000_000_001)).toBe(true);
  first.emit("did-navigate");
  expect(isPreviewSelected(1_000_000_001)).toBe(false);
  setCurrentlySelectedAppId(1_000_000_002, first);
  expect(isPreviewSelected(1_000_000_002)).toBe(true);
  first.emit("destroyed");
  expect(isPreviewSelected(1_000_000_002)).toBe(false);
});

it("keeps a hidden preview selected for GC without deferring idle cleanup", () => {
  const window = Object.assign(new EventEmitter(), {
    id: 6,
  }) as unknown as WebContents;
  setCurrentlySelectedAppId(1_000_000_003, window, { visible: false });
  expect(isPreviewSelected(1_000_000_003)).toBe(true);
  expect(isPreviewVisible(1_000_000_003)).toBe(false);
  setCurrentlySelectedAppId(1_000_000_003, window);
  expect(isPreviewVisible(1_000_000_003)).toBe(true);
  setCurrentlySelectedAppId(null, window);
  expect(isPreviewSelected(1_000_000_003)).toBe(false);
});

it("records every port a workspace runtime announced, and only for workspaces", () => {
  const id = 1_000_000_010;
  recordServedUrl(id, "http://localhost:4100/");
  // A superseded process announcing later adds its port, never replaces one.
  recordServedUrl(id, "http://127.0.0.1:4101");
  recordServedUrl(id, "http://example.com:4102");
  runningApps.set(id, {
    originalUrl: "http://localhost:4103",
    process: null,
    processId: 1,
    mode: "host",
    lastViewedAt: 0,
  });
  try {
    expect(getServedPorts(id).sort()).toEqual([4100, 4101, 4103]);
    forgetServedPorts(id);
    expect(getServedPorts(id)).toEqual([4103]);
  } finally {
    runningApps.delete(id);
  }
  recordServedUrl(7, "http://localhost:4104");
  expect(getServedPorts(7)).toEqual([]);
});

describe("stopAppByInfo", () => {
  beforeEach(() => {
    runningApps.clear();
    vi.clearAllMocks();
    probePortMock.mockImplementation(async (port: number) => port);
  });

  afterEach(() => vi.useRealTimers());

  function exitedRoot({ pipesOpen }: { pipesOpen: boolean }) {
    return Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: 0,
      signalCode: null,
      stdout: { destroyed: !pipesOpen },
      stderr: { destroyed: !pipesOpen },
    }) as unknown as ChildProcess;
  }

  function workspaceApp(process: ChildProcess): RunningAppInfo {
    return { process, processId: 1, mode: "host", lastViewedAt: 0 };
  }

  it("keeps a background stop's runtime when an exited shell left a dev server holding its pipes", async () => {
    const id = 1_000_000_004;
    const appInfo = workspaceApp(exitedRoot({ pipesOpen: true }));
    runningApps.set(id, appInfo);
    await expect(
      stopAppByInfo(id, appInfo, { requireConfirmedExit: true }),
    ).rejects.toMatchObject({
      name: "DyadError",
      kind: DyadErrorKind.Conflict,
    });
    expect(runningApps.get(id)).toBe(appInfo);
    // The exited shell's pid may belong to another process by now.
    expect(treeKillMock).not.toHaveBeenCalled();
    expect(probePortMock).not.toHaveBeenCalled();
  });

  it("lets a user's stop go once no port the exited shell's runtime served on answers", async () => {
    const id = 1_000_000_006;
    recordServedUrl(id, "http://localhost:4321");
    const appInfo = workspaceApp(exitedRoot({ pipesOpen: true }));
    runningApps.set(id, appInfo);
    try {
      await stopAppByInfo(id, appInfo);
      expect(runningApps.has(id)).toBe(false);
      expect(treeKillMock).not.toHaveBeenCalled();
      expect(probePortMock).toHaveBeenCalledWith(getAppPort(id), {
        failClosed: true,
      });
      expect(probePortMock).toHaveBeenCalledWith(4321, { failClosed: true });
    } finally {
      forgetServedPorts(id);
    }
  });

  it("refuses a user's stop while a port the runtime served on still answers", async () => {
    const id = 1_000_000_007;
    recordServedUrl(id, "http://localhost:4322");
    probePortMock.mockImplementation(async (port: number) =>
      port === 4322 ? null : port,
    );
    const appInfo = workspaceApp(exitedRoot({ pipesOpen: true }));
    runningApps.set(id, appInfo);
    try {
      await expect(stopAppByInfo(id, appInfo)).rejects.toMatchObject({
        kind: DyadErrorKind.Conflict,
        message: expect.stringContaining("port 4322"),
      });
      expect(runningApps.get(id)).toBe(appInfo);
    } finally {
      forgetServedPorts(id);
    }
  });

  it("escalates to SIGKILL while the wrapper is still alive", async () => {
    vi.useFakeTimers();
    const id = 1_000_000_008;
    const child = Object.assign(new EventEmitter(), {
      pid: 4243,
      exitCode: null,
      signalCode: null,
      stdout: { destroyed: false },
      stderr: { destroyed: false },
    }) as unknown as ChildProcess;
    // SIGTERM leaves it running; SIGKILL closes it.
    treeKillMock
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        queueMicrotask(() => child.emit("close"));
      });
    const appInfo = workspaceApp(child);
    runningApps.set(id, appInfo);
    const stop = stopAppByInfo(id, appInfo, { requireConfirmedExit: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await stop;
    expect(treeKillMock).toHaveBeenCalledWith(4243, "SIGKILL");
    expect(runningApps.has(id)).toBe(false);
  });

  it("stops a workspace runtime that had already closed without signalling it", async () => {
    const id = 1_000_000_005;
    const appInfo = workspaceApp(exitedRoot({ pipesOpen: false }));
    runningApps.set(id, appInfo);
    await stopAppByInfo(id, appInfo, { requireConfirmedExit: true });
    expect(treeKillMock).not.toHaveBeenCalled();
    expect(runningApps.has(id)).toBe(false);
  });

  it("keeps cloud apps registered when sandbox teardown fails", async () => {
    destroyCloudSandboxMock.mockRejectedValueOnce(new Error("teardown failed"));
    const abortCloudLogs = vi.fn();
    const cloudLogAbortController = {
      abort: abortCloudLogs,
    } as unknown as AbortController;
    const terminateProxyWorker = vi.fn().mockResolvedValue(0);
    const proxyWorker = {
      terminate: terminateProxyWorker,
    } as unknown as NonNullable<RunningAppInfo["proxyWorker"]>;
    const appInfo: RunningAppInfo = {
      process: null,
      processId: 1,
      mode: "cloud",
      cloudSandboxId: "sandbox-1",
      proxyAbortController: new AbortController(),
      lastViewedAt: Date.now(),
      cloudLogAbortController,
      proxyWorker,
    };

    runningApps.set(1, appInfo);

    await expect(stopAppByInfo(1, appInfo)).rejects.toThrow("teardown failed");

    expect(runningApps.get(1)).toBe(appInfo);
    expect(stopCloudSandboxFileSyncMock).toHaveBeenCalledWith(1);
    expect(unregisterRunningCloudSandboxMock).not.toHaveBeenCalled();
    expect(terminateProxyWorker).not.toHaveBeenCalled();
    expect(abortCloudLogs).not.toHaveBeenCalled();
    expect(appInfo.proxyAbortController?.signal.aborted).toBe(false);
  });

  it("cancels and drains background auth registration before tearing down the app", async () => {
    const controller = new AbortController();
    let finish!: () => void;
    const appInfo: RunningAppInfo = {
      process: null,
      processId: 1,
      mode: "host",
      lastViewedAt: 0,
      previewAuthRegistration: {
        controller,
        target: {
          provider: "supabase",
          projectId: "project",
          organizationSlug: "org",
        },
        origin: "http://app-1.localhost:42101",
        settled: new Promise<void>((resolve) => {
          finish = resolve;
        }),
      },
    };
    runningApps.set(1, appInfo);
    const stop = stopAppByInfo(1, appInfo);
    expect(controller.signal.aborted).toBe(true);
    expect(runningApps.get(1)).toBe(appInfo);
    expect(stopCloudSandboxFileSyncMock).not.toHaveBeenCalled();
    finish();
    await stop;
    expect(stopCloudSandboxFileSyncMock).toHaveBeenCalledWith(1);
    expect(runningApps.has(1)).toBe(false);
  });

  it("removes cloud apps after sandbox teardown succeeds", async () => {
    const abortCloudLogs = vi.fn();
    const cloudLogAbortController = {
      abort: abortCloudLogs,
    } as unknown as AbortController;
    const terminateProxyWorker = vi.fn().mockResolvedValue(0);
    const proxyWorker = {
      terminate: terminateProxyWorker,
    } as unknown as NonNullable<RunningAppInfo["proxyWorker"]>;
    const appInfo: RunningAppInfo = {
      process: null,
      processId: 1,
      mode: "cloud",
      cloudSandboxId: "sandbox-1",
      lastViewedAt: Date.now(),
      cloudLogAbortController,
      proxyWorker,
    };

    runningApps.set(1, appInfo);

    await stopAppByInfo(1, appInfo);

    expect(destroyCloudSandboxMock).toHaveBeenCalledWith("sandbox-1");
    expect(stopCloudSandboxFileSyncMock).toHaveBeenCalledWith(1);
    expect(terminateProxyWorker).toHaveBeenCalled();
    expect(abortCloudLogs).toHaveBeenCalled();
    expect(unregisterRunningCloudSandboxMock).toHaveBeenCalledWith({
      appId: 1,
    });
    expect(runningApps.has(1)).toBe(false);
  });
});

describe("removeAppIfCurrentProcess", () => {
  beforeEach(() => {
    runningApps.clear();
    vi.clearAllMocks();
    endRecordingForAppMock.mockResolvedValue({ envRestored: true });
  });

  const hostApp = (process: ChildProcess): RunningAppInfo => ({
    process,
    processId: 1,
    mode: "host",
    lastViewedAt: Date.now(),
  });

  it("ends the recording when the dev server exits on its own", () => {
    const process = { pid: 111 } as ChildProcess;
    runningApps.set(1, hostApp(process));

    removeAppIfCurrentProcess(1, process);

    expect(runningApps.has(1)).toBe(false);
    expect(endRecordingForAppMock).toHaveBeenCalledWith(1, "app-stopped", {
      skipRestart: true,
    });
  });

  // Isolation setup restarts the app it is preparing to record. `stopAppByInfo`
  // only removes the map entry after the kill resolves, and this callback runs
  // first — so without the marker the session cancels itself during setup.
  it("leaves the recording alone for a recording-owned restart", () => {
    const process = { pid: 111 } as ChildProcess;
    const appInfo = hostApp(process);
    appInfo.recordingOwnedRestart = true;
    runningApps.set(1, appInfo);

    removeAppIfCurrentProcess(1, process);

    expect(runningApps.has(1)).toBe(false);
    expect(endRecordingForAppMock).not.toHaveBeenCalled();
  });

  it("marks the entry before the kill so the close callback can see it", async () => {
    const listeners: Array<(code: number | null) => void> = [];
    const process = {
      pid: 111,
      on: (event: string, listener: (code: number | null) => void) => {
        if (event === "close") listeners.push(listener);
      },
    } as unknown as ChildProcess;
    const appInfo = hostApp(process);
    runningApps.set(1, appInfo);

    const stopped = stopAppByInfo(1, appInfo, { recordingOwnedRestart: true });
    // Stand in for the real child's exit: the listener fires while the entry is
    // still current, which is exactly when the marker has to already be set.
    expect(runningApps.get(1)?.recordingOwnedRestart).toBe(true);
    removeAppIfCurrentProcess(1, process);
    for (const listener of listeners) listener(null);
    await stopped;

    expect(endRecordingForAppMock).not.toHaveBeenCalled();
  });

  // The marker is a one-way bit on a shared mutable object. A stop that throws
  // after latching it leaves the entry in `runningApps` still marked, and the
  // next legitimate `app-stopped` would be suppressed by a restart that is long
  // over — holding the session's claim with no preview left to record.
  it("clears the recording marker when the stop fails after latching it", async () => {
    const process = {
      pid: 111,
      on: (event: string, listener: (code: number | null) => void) => {
        if (event === "close") queueMicrotask(() => listener(null));
      },
    } as unknown as ChildProcess;
    const appInfo = hostApp(process);
    appInfo.proxyWorker = {
      terminate: vi.fn().mockRejectedValue(new Error("terminate failed")),
    } as unknown as NonNullable<RunningAppInfo["proxyWorker"]>;
    runningApps.set(1, appInfo);

    await expect(
      stopAppByInfo(1, appInfo, { recordingOwnedRestart: true }),
    ).rejects.toThrow("terminate failed");
    expect(runningApps.get(1)?.recordingOwnedRestart).toBe(false);

    removeAppIfCurrentProcess(1, process);

    expect(endRecordingForAppMock).toHaveBeenCalledWith(1, "app-stopped", {
      skipRestart: true,
    });
  });
});

describe("getRunningAppProcessPids", () => {
  beforeEach(() => {
    runningApps.clear();
  });

  it("returns only host-mode spawned process pids", () => {
    runningApps.set(1, {
      process: { pid: 111 },
      processId: 1,
      mode: "host",
      lastViewedAt: Date.now(),
    } as RunningAppInfo);
    runningApps.set(2, {
      process: { pid: 222 },
      processId: 2,
      mode: "docker",
      lastViewedAt: Date.now(),
    } as RunningAppInfo);
    runningApps.set(3, {
      process: null,
      processId: 3,
      mode: "cloud",
      lastViewedAt: Date.now(),
    });

    expect(getRunningAppProcessPids()).toEqual([{ appId: 1, pid: 111 }]);
  });
});

describe("stopAllAppsSync", () => {
  beforeEach(() => {
    runningApps.clear();
    vi.clearAllMocks();
  });

  it("keeps a host app tracked when synchronous termination fails", () => {
    killProcessTreeSyncMock.mockReturnValue(false);
    runningApps.set(1, {
      process: { pid: 111 },
      processId: 1,
      mode: "host",
      lastViewedAt: Date.now(),
    } as RunningAppInfo);

    stopAllAppsSync();

    expect(killProcessTreeSyncMock).toHaveBeenCalledWith(111);
    expect(runningApps.has(1)).toBe(true);
  });

  it("removes a host app after synchronous termination succeeds", () => {
    killProcessTreeSyncMock.mockReturnValue(true);
    runningApps.set(1, {
      process: { pid: 111 },
      processId: 1,
      mode: "host",
      lastViewedAt: Date.now(),
    } as RunningAppInfo);

    stopAllAppsSync();

    expect(runningApps.has(1)).toBe(false);
  });
});

describe("forceKillProcessTree", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** A child whose `close`/`error` listeners the test drives by hand. */
  function fakeChild({
    pid,
    exitCode = null,
  }: {
    pid: number | undefined;
    exitCode?: number | null;
  }) {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    return {
      child: {
        pid,
        exitCode,
        signalCode: null,
        once: (event: string, listener: (...args: unknown[]) => void) => {
          listeners.set(event, listener);
        },
      } as unknown as ChildProcess,
      emit: (event: string) => listeners.get(event)?.(),
      listens: (event: string) => listeners.has(event),
    };
  }

  it("resolves true once the tree closes", async () => {
    const { child, emit } = fakeChild({ pid: 111 });
    const settled = forceKillProcessTree(child, 50);
    emit("close");

    await expect(settled).resolves.toBe(true);
    expect(treeKillMock).toHaveBeenCalledWith(111, "SIGKILL");
  });

  it("resolves false when the tree outlives the window", async () => {
    const { child } = fakeChild({ pid: 111 });

    await expect(forceKillProcessTree(child, 10)).resolves.toBe(false);
    expect(treeKillMock).toHaveBeenCalledWith(111, "SIGKILL");
  });

  it("returns an unconfirmed verdict immediately when signalling fails", async () => {
    const { child } = fakeChild({ pid: 111 });
    treeKillMock.mockReturnValueOnce(new Error("permission denied"));
    vi.useFakeTimers();
    try {
      await expect(forceKillProcessTree(child)).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves false when the child reports an error instead", async () => {
    const { child, emit } = fakeChild({ pid: 111 });
    const settled = forceKillProcessTree(child, 50);
    emit("error");

    await expect(settled).resolves.toBe(false);
  });

  describe("when the root shell has already exited", () => {
    const originalPlatform = process.platform;

    function setPlatform(platform: NodeJS.Platform) {
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: platform,
      });
    }

    afterEach(() => {
      setPlatform(originalPlatform);
    });

    it.each(["linux", "darwin"] as const)(
      "signals but does not confirm on %s",
      async (platform) => {
        // The E2E runtime spawns a shell, and `npm run dev` forks a server that
        // routinely outlives it. The signal still goes out — reading the root's
        // exit as "the tree is gone" would skip SIGKILL for exactly the survivor
        // holding the sandbox — but a descendant that daemonized is unreachable
        // from this pid and emits no `close`, so this cannot claim confirmation.
        // Since `killProcess` runs first, an exited root is the COMMON case; a
        // `true` here would make the caller's guard decorative.
        setPlatform(platform);
        const { child, listens } = fakeChild({ pid: 111, exitCode: 0 });

        await expect(forceKillProcessTree(child, 50)).resolves.toBe(false);
        expect(treeKillMock).toHaveBeenCalledWith(111, "SIGKILL");
        // No `close` is coming for a root that already exited, so it must not
        // wait for one.
        expect(listens("close")).toBe(false);
      },
    );

    it("does not signal a dead pid on Windows, where it may have been reused", async () => {
      // `taskkill /T` walks from the live root, so it cannot reach a descendant
      // here anyway. All it can do is fail, or force-kill a stranger's tree.
      setPlatform("win32");
      const { child, listens } = fakeChild({ pid: 111, exitCode: 0 });

      await expect(forceKillProcessTree(child, 50)).resolves.toBe(false);
      expect(treeKillMock).not.toHaveBeenCalled();
      expect(listens("close")).toBe(false);
    });

    it("still signals a live root on Windows", async () => {
      setPlatform("win32");
      const { child, emit } = fakeChild({ pid: 111 });
      const settled = forceKillProcessTree(child, 50);
      emit("close");

      await expect(settled).resolves.toBe(true);
      expect(treeKillMock).toHaveBeenCalledWith(111, "SIGKILL");
    });
  });

  it("reports failure for a child that never started", async () => {
    const { child } = fakeChild({ pid: undefined });

    await expect(forceKillProcessTree(child, 50)).resolves.toBe(false);
    expect(treeKillMock).not.toHaveBeenCalled();
  });
});
