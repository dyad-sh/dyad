import { beforeEach, describe, expect, it, vi } from "vitest";
import { systemContracts } from "../types/system";
import {
  retainCapture,
  getCapture,
  discardCapture,
} from "../utils/screenshot_captures";
import { miscContracts } from "../types/misc";

const mocks = vi.hoisted(() => ({
  handlers: new Map<unknown, (event: unknown, req: unknown) => Promise<any>>(),
  readEffectiveSettings: vi.fn(),
  readSettings: vi.fn(),
  writeClipboardImage: vi.fn(),
  collectProcessCensusNow: vi.fn(),
}));

vi.mock("@/main/clipboard_image", () => ({
  writeClipboardImage: mocks.writeClipboardImage,
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/dyad-test" },
  BrowserWindow: {},
  clipboard: {},
}));
vi.mock("./base", () => ({
  createTypedHandler: (
    contract: unknown,
    handler: (event: unknown, req: unknown) => Promise<any>,
  ) => mocks.handlers.set(contract, handler),
}));
vi.mock("../../main/settings", () => ({
  readEffectiveSettings: mocks.readEffectiveSettings,
  readSettings: mocks.readSettings,
}));
vi.mock("@/ipc/utils/socket_firewall", () => ({
  getPackageManagerCommandEnv: () => ({}),
  PNPM_PM_ON_FAIL_IGNORE_ARG: "",
}));
vi.mock("../utils/runShellCommand", () => ({
  runShellCommand: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../utils/codebase", () => ({
  extractCodebase: vi.fn().mockResolvedValue({ formattedOutput: "" }),
}));
vi.mock("../../utils/crash_dump_report", () => ({
  collectCrashDumps: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../utils/process_memory_diagnostics", () => ({
  collectProcessMemoryDiagnostics: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../utils/process_sampler", () => ({
  collectProcessCensusNow: mocks.collectProcessCensusNow,
}));
vi.mock("../utils/process_manager", () => ({
  getRunningAppProcessPids: () => [],
}));
vi.mock("../../main/previous_session_crash", () => ({
  getPreviousSessionCrashDump: vi.fn(),
}));
vi.mock("../../main/updater_state", () => ({
  getLastUpdaterError: vi.fn(() => null),
}));
vi.mock("../../paths/paths", () => ({
  getDyadAppPath: (appPath: string) => appPath,
}));
vi.mock("../../db", () => {
  const date = new Date(0);
  return {
    db: {
      query: {
        chats: {
          findFirst: vi.fn().mockResolvedValue({
            id: 1,
            appId: 2,
            title: "chat",
            initialCommitHash: null,
            createdAt: date,
            messages: [],
            modelSelection: {
              provider: "auto",
              name: "auto",
              effortLevel: "default",
            },
          }),
        },
        apps: {
          findFirst: vi.fn().mockResolvedValue({
            id: 2,
            name: "app",
            path: "app",
            createdAt: date,
            updatedAt: date,
            chatContext: null,
          }),
        },
      },
      select: () => ({ from: () => Promise.resolve([]) }),
    },
  };
});

import log from "electron-log";
import { extractCodebase } from "../../utils/codebase";
import { registerDebugHandlers } from "./debug_handlers";

describe("getSessionDebugBundle", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.collectProcessCensusNow.mockReset().mockResolvedValue(null);
    registerDebugHandlers();
  });

  it("reports the effective settings the app runs with", async () => {
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
      selectedTemplateId: "react",
      enableAutoUpdate: true,
      releaseChannel: "stable",
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue({
      ...settings,
      blockUnsafeNpmPackages: false,
    });

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    const bundle = await handler({}, { chatId: 1 });

    expect(bundle.settings.blockUnsafeNpmPackages).toBe(false);
  });

  it("reads the logs before extracting the codebase, which can flood them", async () => {
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
      selectedTemplateId: "react",
      enableAutoUpdate: true,
      releaseChannel: "stable",
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue(settings);
    const getLogFile = vi
      .spyOn(log.transports.file, "getFile")
      .mockReturnValue({ path: "/tmp/dyad-test/missing.log" } as any);
    vi.mocked(extractCodebase).mockClear();

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    await handler({}, { chatId: 1 });

    expect(getLogFile).toHaveBeenCalledOnce();
    expect(extractCodebase).toHaveBeenCalledOnce();
    expect(getLogFile.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(extractCodebase).mock.invocationCallOrder[0],
    );
    getLogFile.mockRestore();
  });

  it("includes the latest performance snapshot", async () => {
    const lastKnownPerformance = {
      timestamp: Date.now(),
      memoryUsageMB: 400,
      processCpuPercent: { browser: 0.3, tab: 85 },
      uiRendererCpuPercent: 80,
    };
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
      lastKnownPerformance,
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue(settings);

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    const bundle = await handler({}, { chatId: 1 });

    expect(bundle.performance).toEqual(lastKnownPerformance);
  });

  it("leaves out a snapshot written by an earlier session", async () => {
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
      lastKnownPerformance: {
        // Before this process started.
        timestamp: Date.now() - process.uptime() * 1000 - 60_000,
        memoryUsageMB: 400,
        processCpuPercent: { tab: 85 },
      },
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue(settings);

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    const bundle = await handler({}, { chatId: 1 });

    expect(bundle.performance).toBeNull();
  });

  it("includes the process census and other programs", async () => {
    const census = {
      sampledAt: 1,
      intervalSeconds: 300,
      devServers: [],
      mcpServers: [],
      helpers: [{ name: "git", processCount: 1, cpuPercent: 2, memoryMB: 5 }],
      leftovers: [],
      otherProgramsCpuPercent: 40,
    };
    const otherPrograms = {
      sampledAt: 1,
      intervalSeconds: 300,
      topByCpu: [
        { name: "Slack", processCount: 1, cpuPercent: 40, memoryMB: 300 },
      ],
    };
    mocks.collectProcessCensusNow.mockResolvedValue({ census, otherPrograms });
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue(settings);

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    const bundle = await handler({}, { chatId: 1 });

    expect(bundle.processCensus).toEqual(census);
    expect(bundle.otherPrograms).toEqual(otherPrograms);
  });

  it("reports no performance snapshot before the first heartbeat", async () => {
    const settings = {
      selectedModel: { provider: "auto", name: "auto" },
      providerSettings: {},
    };
    mocks.readSettings.mockReturnValue(settings);
    mocks.readEffectiveSettings.mockResolvedValue(settings);

    const handler = mocks.handlers.get(miscContracts.getSessionDebugBundle)!;
    const bundle = await handler({}, { chatId: 1 });

    expect(bundle.performance).toBeNull();
  });
});

describe("screenshot clipboard handoff", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.writeClipboardImage.mockReset();
    registerDebugHandlers();
  });
  it("retains the capture until the asynchronous clipboard write finishes", async () => {
    const id = "clipboard-pending";
    const image = {} as Electron.NativeImage;
    retainCapture(id, image);
    let finish!: () => void;
    mocks.writeClipboardImage.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const result = mocks.handlers.get(systemContracts.recopyScreenshot)!(
      {},
      { captureId: id },
    );
    expect(getCapture(id)).toBe(image);
    finish();
    await expect(result).resolves.toEqual({ copied: true });
    expect(getCapture(id)).toBeUndefined();
  });
  it("preserves the capture if clipboard access fails", async () => {
    const id = "clipboard-failed";
    const image = {} as Electron.NativeImage;
    retainCapture(id, image);
    mocks.writeClipboardImage.mockRejectedValue(new Error("clipboard denied"));
    try {
      await expect(
        mocks.handlers.get(systemContracts.recopyScreenshot)!(
          {},
          { captureId: id },
        ),
      ).resolves.toEqual({ copied: false, retained: true });
      expect(getCapture(id)).toBe(image);
    } finally {
      discardCapture(id);
    }
  });
});
