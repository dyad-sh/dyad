import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatDuration,
  normalizePtyOutput,
  PtyCommandExecutionError,
  runPtyCommand,
  terminatePtyProcess,
} from "./pty_command_runner";
import { OUTPUT_TRUNCATION_MARKER } from "./bounded_output_buffer";

const { processSpawnMock, spawnMock } = vi.hoisted(() => ({
  processSpawnMock: vi.fn(),
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual =
    await vi.importActual<typeof import("node:child_process")>(
      "node:child_process",
    );

  return {
    ...actual,
    default: {
      ...(("default" in actual ? actual.default : actual) as Record<
        string,
        unknown
      >),
      spawn: processSpawnMock,
    },
    spawn: processSpawnMock,
  };
});

vi.mock("node-pty", () => ({
  spawn: spawnMock,
}));

interface MockPtyController {
  emitData(data: string): void;
  emitExit(event: { exitCode: number; signal?: number }): void;
  dataListenerCount(): number;
  exitListenerCount(): number;
  pty: {
    pid: number;
    kill: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    onExit: ReturnType<typeof vi.fn>;
  };
}

function createMockPtyController(): MockPtyController {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();

  return {
    emitData(data) {
      for (const listener of dataListeners) {
        listener(data);
      }
    },
    emitExit(event) {
      for (const listener of exitListeners) {
        listener(event);
      }
    },
    dataListenerCount: () => dataListeners.size,
    exitListenerCount: () => exitListeners.size,
    pty: {
      pid: 1234,
      kill: vi.fn(),
      onData: vi.fn((listener: (data: string) => void) => {
        dataListeners.add(listener);
        return {
          dispose: () => dataListeners.delete(listener),
        };
      }),
      onExit: vi.fn(
        (listener: (event: { exitCode: number; signal?: number }) => void) => {
          exitListeners.add(listener);
          return {
            dispose: () => exitListeners.delete(listener),
          };
        },
      ),
    },
  };
}

async function withPlatform<T>(
  platform: NodeJS.Platform,
  callback: () => Promise<T>,
): Promise<T> {
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });

  try {
    return await callback();
  } finally {
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: originalPlatform,
    });
  }
}

describe("normalizePtyOutput", () => {
  it("strips ANSI sequences and keeps the last carriage-return update", () => {
    expect(
      normalizePtyOutput(
        "\u001b]0;npm install\u0007\u001b[32mfetching\u001b[0m\rfetched\nabc\bXY\r\n",
      ),
    ).toBe("fetched\nabXY");
  });

  it("preserves carriage-return frames when requested", () => {
    expect(
      normalizePtyOutput("Progress 1\rProgress 2\rFailed to download\n", {
        preserveCarriageReturnFrames: true,
      }),
    ).toBe("Progress 1\nProgress 2\nFailed to download");
  });
});

describe("formatDuration", () => {
  it("formats user-facing timeout durations in readable units", () => {
    expect(formatDuration(25)).toBe("25 ms");
    expect(formatDuration(30_000)).toBe("30 seconds");
    expect(formatDuration(10 * 60 * 1000)).toBe("10 minutes");
  });
});

describe("runPtyCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    processSpawnMock.mockReturnValue({
      once: vi.fn().mockReturnThis(),
      unref: vi.fn(),
    });
  });

  it("captures normalized PTY output on success", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("npx", ["sfw", "--help"], {
      cwd: "/tmp/app",
    });

    expect(spawnMock).toHaveBeenCalledWith(
      "npx",
      ["sfw", "--help"],
      expect.objectContaining({
        cols: 160,
        cwd: "/tmp/app",
        encoding: "utf8",
        env: process.env,
        name: "xterm-color",
        rows: 24,
      }),
    );

    controller.emitData("\u001b[32mResolving\u001b[0m\rResolved\n");
    controller.emitData("added 1 package\r\n");
    controller.emitExit({ exitCode: 0 });

    await expect(promise).resolves.toEqual({
      output: "Resolved\nadded 1 package",
    });
    expect(controller.dataListenerCount()).toBe(0);
    expect(controller.exitListenerCount()).toBe(0);
  });

  it("retains only the newest output bytes from noisy commands", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("pnpm", ["install"], {
      maxOutputBytes: 16,
    });

    controller.emitData("a".repeat(1_000_000));
    controller.emitData("0123456789abcdef");
    controller.emitExit({ exitCode: 1 });

    await expect(promise).rejects.toMatchObject({
      output: OUTPUT_TRUNCATION_MARKER.trimEnd() + "\n0123456789abcdef",
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("strips split ANSI sequences before truncating PTY output", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("pnpm", ["install"], {
      maxOutputBytes: 10,
    });

    controller.emitData("1234567890\u001b[38;");
    controller.emitData("5;123mFAILURE");
    controller.emitExit({ exitCode: 1 });

    await expect(promise).rejects.toMatchObject({
      output: OUTPUT_TRUNCATION_MARKER.trimEnd() + "\n890FAILURE",
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("recovers after an unterminated OSC sequence reaches a new line", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("pnpm", ["install"]);

    controller.emitData("\u001b]0;unterminated title");
    controller.emitData("\nvisible failure\n");
    controller.emitExit({ exitCode: 1 });

    await expect(promise).rejects.toMatchObject({
      output: "visible failure",
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("rejects with the captured output when the PTY exits non-zero", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("pnpm", ["add", "react"]);

    controller.emitData("blocked react\n");
    controller.emitExit({ exitCode: 1 });

    await expect(promise).rejects.toMatchObject({
      exitCode: 1,
      message: "Command 'pnpm add react' exited with code 1",
      name: "PtyCommandExecutionError",
      output: "blocked react",
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("rejects when the PTY exits due to a signal even with exit code zero", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("pnpm", ["add", "react"]);

    controller.emitData("Progress 1\rProgress 2\r");
    controller.emitExit({ exitCode: 0, signal: 15 });

    await expect(promise).rejects.toMatchObject({
      exitCode: 0,
      message: "Command 'pnpm add react' was terminated by signal 15",
      output: "Progress 1\nProgress 2",
      signal: 15,
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("kills the PTY and rejects when the command times out", async () => {
    await withPlatform("darwin", async () => {
      vi.useFakeTimers();
      const controller = createMockPtyController();
      spawnMock.mockReturnValue(controller.pty);

      const promise = runPtyCommand("npx", ["sfw"], {
        timeoutMs: 25,
      });
      controller.emitData("still running");
      const handledPromise = promise.catch((error) => error);

      await vi.advanceTimersByTimeAsync(25);
      await expect(handledPromise).resolves.toMatchObject({
        exitCode: null,
        message:
          "Command 'npx sfw' timed out after 25 ms. The command may be stuck. Check your network or environment and try again.",
        output:
          "still running\nCommand 'npx sfw' timed out after 25 ms. The command may be stuck. Check your network or environment and try again.",
      } satisfies Partial<PtyCommandExecutionError>);
      expect(controller.pty.kill).toHaveBeenCalledTimes(1);
    });
  });

  it("uses the display-command override in PTY exit errors", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand(
      "cmd.exe",
      ["/d", "/s", "/c", '"npx.cmd" "--yes" "sfw@2.0.4"'],
      {
        displayCommand: "npx --yes sfw@2.0.4",
      },
    );

    controller.emitExit({ exitCode: 1 });

    await expect(promise).rejects.toMatchObject({
      message: "Command 'npx --yes sfw@2.0.4' exited with code 1",
    } satisfies Partial<PtyCommandExecutionError>);
  });

  it("terminates a silent Windows command once its PID becomes available after timeout", async () => {
    await withPlatform("win32", async () => {
      vi.useFakeTimers();
      const controller = createMockPtyController();
      controller.pty.pid = 0;
      spawnMock.mockReturnValue(controller.pty);
      const command = runPtyCommand("pnpm", ["--version"], { timeoutMs: 100 });
      const rejection = expect(command).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(200);
      await rejection;
      expect(processSpawnMock).not.toHaveBeenCalled();
      expect(controller.pty.kill).not.toHaveBeenCalled();

      controller.pty.pid = 4321;
      await vi.advanceTimersByTimeAsync(100);
      expect(processSpawnMock).toHaveBeenCalledExactlyOnceWith(
        "taskkill",
        ["/F", "/T", "/PID", "4321"],
        expect.anything(),
      );
      expect(controller.exitListenerCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("stops waiting for a Windows PID if ConPTY exits during startup", () => {
    vi.useFakeTimers();
    const controller = createMockPtyController();
    controller.pty.pid = 0;
    terminatePtyProcess(controller.pty, "win32");
    controller.emitExit({ exitCode: -1 });
    expect(controller.exitListenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(processSpawnMock).not.toHaveBeenCalled();
    expect(controller.pty.kill).not.toHaveBeenCalled();
  });

  it("uses taskkill to terminate the PTY process tree on Windows timeouts", async () => {
    await withPlatform("win32", async () => {
      vi.useFakeTimers();
      const controller = createMockPtyController();
      controller.pty.pid = 4321;
      spawnMock.mockReturnValue(controller.pty);

      const promise = runPtyCommand("npx", ["sfw"], {
        timeoutMs: 25,
      });
      const handledPromise = promise.catch((error) => error);

      await vi.advanceTimersByTimeAsync(25);
      await expect(handledPromise).resolves.toBeInstanceOf(
        PtyCommandExecutionError,
      );

      expect(processSpawnMock).toHaveBeenCalledWith(
        "taskkill",
        ["/F", "/T", "/PID", "4321"],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      expect(controller.pty.kill).not.toHaveBeenCalled();
    });
  });

  it("passes args as a pre-built command-line string when useVerbatimArguments is set", async () => {
    // The Windows batch path hands runPtyCommand the already cmd-quoted
    // `/d /s /c "..."` payload and asks node-pty to forward it verbatim (as a
    // string) so node-pty's argsToCommandLine doesn't MSVC-escape it a second
    // time.
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand(
      "cmd.exe",
      ["/d", "/s", "/c", '"npx.cmd playwright test --grep "(a|b) c""'],
      {
        useVerbatimArguments: true,
      },
    );

    expect(spawnMock).toHaveBeenCalledWith(
      "cmd.exe",
      // Joined into a single verbatim command line, NOT an array.
      '/d /s /c "npx.cmd playwright test --grep "(a|b) c""',
      expect.objectContaining({ encoding: "utf8" }),
    );

    controller.emitExit({ exitCode: 0 });
    await expect(promise).resolves.toEqual({ output: "" });
  });

  it("passes args as an array (letting node-pty MSVC-quote them) without useVerbatimArguments", async () => {
    const controller = createMockPtyController();
    spawnMock.mockReturnValue(controller.pty);

    const promise = runPtyCommand("node.exe", ["script.js", "a b"], {});

    // For a real executable, args stay an array so node-pty applies its
    // normal argv-quoting (e.g. quoting "a b" for its embedded space).
    expect(spawnMock).toHaveBeenCalledWith(
      "node.exe",
      ["script.js", "a b"],
      expect.objectContaining({ encoding: "utf8" }),
    );

    controller.emitExit({ exitCode: 0 });
    await expect(promise).resolves.toEqual({ output: "" });
  });
});
