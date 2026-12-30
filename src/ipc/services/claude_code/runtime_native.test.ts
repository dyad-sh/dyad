// @vitest-environment node
// Real child processes (no spawn mocks): this must pass on Windows CI too,
// where Dyad stops the CLI's process tree with taskkill instead of a signal
// to its process group.
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import treeKill from "tree-kill";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claudeArguments,
  removeStaleGitIndexLock,
  runClaudeTurn,
  type CliControlRequest,
  type CliEvent,
} from "./runtime";

// The real tree-kill, watched so a test can see which pids it is given.
vi.mock("tree-kill", async (importOriginal) => {
  const actual = await importOriginal<{
    default: typeof import("tree-kill");
  }>();
  return { default: vi.fn(actual.default) };
});

const fakeCli = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "testing",
  "fake_native_cli.mjs",
);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "win32") return true;
  // A killed process whose parent already exited stays a zombie until the
  // system reaps it. It runs nothing, so it does not count.
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)])
      .toString()
      .trim()
      .startsWith("Z");
  } catch {
    return false;
  }
}

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    // Windows can hold a folder briefly after the process in it exits.
    directories.splice(0).map((d) =>
      rm(d, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      }),
    ),
  );
});

const native = {
  allowedTools: ["Read", "Write", "Bash"],
  permissionMode: "auto" as const,
  appendSystemPromptPath: "/prompt.txt",
  hooks: { PreToolUse: ["pre"], PostToolUse: ["post"] },
};

describe("native Claude Code turns", () => {
  it("builds terminal-like arguments with Dyad's reviewed tools", () => {
    const args = claudeArguments({
      cwd: "/app",
      prompt: "untrusted prompt",
      model: "sonnet",
      sessionId: "session",
      resume: true,
      freshSystemPrompt: true,
      mcpConfigPath: "/mcp.json",
      native,
    });
    expect(args).not.toContain("--restricted");
    expect(args).not.toContain("--strict-mcp-config");
    expect(args).not.toContain("--disable-slash-commands");
    // Only the built-in tools Dyad has reviewed.
    expect(args).not.toContain("--disallowedTools");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Write,Bash");
    expect(args[args.indexOf("--tools") + 2]).toMatch(/^--/);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(args[args.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
    // Never the app folder's project or local settings: an imported repo
    // could add hooks, loosen permissions or redirect the API endpoint.
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    expect(JSON.parse(args[args.indexOf("--settings") + 1])).toEqual({
      autoMemoryEnabled: false,
    });
    expect(args[args.indexOf("--append-system-prompt-file") + 1]).toBe(
      "/prompt.txt",
    );
    // Sessions are never rewound or forked.
    expect(args).not.toContain("--resume-session-at");
    expect(args).not.toContain("--fork-session");
    expect(args[args.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
    expect(args).not.toContain("untrusted prompt");
  });

  it("lets referenced apps be read without approval prompts", () => {
    const args = claudeArguments({
      cwd: "/app",
      prompt: "p",
      model: "sonnet",
      sessionId: "s",
      resume: false,
      mcpConfigPath: "/mcp.json",
      native: { ...native, addDirs: ["/apps/other one"] },
    });
    expect(args[args.indexOf("--add-dir") + 1]).toBe("/apps/other one");
    // A flag must follow the variadic --add-dir so no later value is
    // mistaken for another directory.
    expect(args[args.indexOf("--add-dir") + 2]).toMatch(/^--/);
  });

  it("answers control requests and stops the CLI and its background work after the result", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const pidFile = path.join(directory, "background.pid");
    const events: CliEvent[] = [];
    const requests: CliControlRequest[] = [];
    const started = Date.now();
    await runClaudeTurn({
      cwd: directory,
      prompt: "start a watcher",
      model: "sonnet",
      sessionId: "session-1",
      resume: false,
      signal: new AbortController().signal,
      mcpConfigPath: path.join(directory, "mcp.json"),
      native,
      command: {
        executable: process.execPath,
        args: [fakeCli, "--fake-pid-file", pidFile],
      },
      onEvent: async (event) => {
        events.push(event);
      },
      onControlRequest: async (request) => {
        requests.push(request);
        return request.subtype === "can_use_tool"
          ? { behavior: "allow", updatedInput: request.input }
          : {};
      },
    });
    // The fake never exits on its own; Dyad must stop it shortly after the
    // result instead of waiting for the background task.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(requests.map((r) => r.subtype)).toEqual([
      "can_use_tool",
      "hook_callback",
      "hook_callback",
    ]);
    expect(
      requests
        .filter((r) => r.subtype === "hook_callback")
        .map((r) => r.callback_id),
    ).toEqual(["pre", "post"]);
    const toolResult = events.find((e) => e.type === "user");
    expect(JSON.stringify(toolResult)).toContain("permission: allow");
    expect(events.some((e) => e.type === "result")).toBe(true);
    // Control traffic is handled by the runtime, not forwarded as events.
    expect(events.some((e) => e.type === "control_request")).toBe(false);
    const backgroundPid = Number(await readFile(pidFile, "utf8"));
    await vi.waitFor(() => expect(isAlive(backgroundPid)).toBe(false), {
      timeout: 10_000,
      interval: 100,
    });
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "stops background work the CLI leaves behind when it exits first",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
      directories.push(directory);
      const pidFile = path.join(directory, "background.pid");
      await runClaudeTurn({
        cwd: directory,
        prompt: "start a watcher",
        model: "sonnet",
        sessionId: "session-3",
        resume: false,
        signal: new AbortController().signal,
        mcpConfigPath: path.join(directory, "mcp.json"),
        native,
        command: {
          executable: process.execPath,
          args: [
            fakeCli,
            "--fake-pid-file",
            pidFile,
            "--fake-exit-after-result",
            "--fake-stubborn-child",
          ],
        },
        onEvent: async () => {},
        onControlRequest: async (request) =>
          request.subtype === "can_use_tool"
            ? { behavior: "allow", updatedInput: request.input }
            : {},
      });
      // Already gone when the turn settles, before Dyad reconciles and
      // commits, even though it ignored SIGTERM.
      expect(isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "settles when the CLI crashes while a child keeps its output open",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
      directories.push(directory);
      const pidFile = path.join(directory, "holder.pid");
      await expect(
        runClaudeTurn({
          cwd: directory,
          prompt: "crash",
          model: "sonnet",
          sessionId: "session-crash",
          resume: false,
          signal: new AbortController().signal,
          mcpConfigPath: path.join(directory, "mcp.json"),
          native,
          command: {
            executable: process.execPath,
            args: [
              fakeCli,
              "--fake-pid-file",
              pidFile,
              "--fake-crash-holding-output",
            ],
          },
          onEvent: async () => {},
          onControlRequest: async () => ({}),
        }),
      ).rejects.toThrow();
      expect(isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
    },
    30_000,
  );

  it("settles when a process Dyad cannot stop keeps the CLI's output open", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const pidFile = path.join(directory, "holder.pid");
    try {
      await expect(
        runClaudeTurn({
          cwd: directory,
          prompt: "crash",
          model: "sonnet",
          sessionId: "session-crash-detached",
          resume: false,
          signal: new AbortController().signal,
          mcpConfigPath: path.join(directory, "mcp.json"),
          native,
          command: {
            executable: process.execPath,
            args: [
              fakeCli,
              "--fake-pid-file",
              pidFile,
              "--fake-crash-holding-output",
              "--fake-detached-holder",
            ],
          },
          onEvent: async () => {},
          onControlRequest: async () => ({}),
        }),
      ).rejects.toThrow();
    } finally {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid && isAlive(pid)) {
        process.kill(pid);
        // It runs in the test folder, which Windows cannot remove while it is in use.
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
          timeout: 5_000,
          interval: 100,
        });
      }
    }
  }, 30_000);

  it("never kills an exited CLI's pid on Windows", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const pidFile = path.join(directory, "background.pid");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(treeKill).mockClear();
    try {
      // The CLI exits after its result, while its child keeps the output
      // open past the 1.5 s stop that follows a result.
      await runClaudeTurn({
        cwd: directory,
        prompt: "start a watcher",
        model: "sonnet",
        sessionId: "session-exited",
        resume: false,
        signal: new AbortController().signal,
        mcpConfigPath: path.join(directory, "mcp.json"),
        native,
        command: {
          executable: process.execPath,
          args: [
            fakeCli,
            "--fake-pid-file",
            pidFile,
            "--fake-exit-after-result",
            "--fake-child-holds-output",
          ],
        },
        onEvent: async () => {},
        onControlRequest: async (request) =>
          request.subtype === "can_use_tool"
            ? { behavior: "allow", updatedInput: request.input }
            : {},
      });
      expect(treeKill).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", platform);
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid && isAlive(pid)) {
        process.kill(pid);
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
          timeout: 5_000,
          interval: 100,
        });
      }
    }
  }, 30_000);

  it.each([
    { stop: "Dyad's stop after the result", aborts: false },
    { stop: "a stopped turn", aborts: true },
  ])(
    "on Windows, removes a Git lock only when a tool may have been killed: $stop",
    async ({ aborts }) => {
      const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
      directories.push(directory);
      const pidFile = path.join(directory, "background.pid");
      await mkdir(path.join(directory, ".git"));
      const lock = path.join(directory, ".git", "index.lock");
      const controller = new AbortController();
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      // tree-kill would run taskkill, which only Windows has.
      if (process.platform !== "win32")
        vi.mocked(treeKill).mockImplementation((pid) => {
          process.kill(pid, "SIGKILL");
        });
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        await runClaudeTurn({
          cwd: directory,
          prompt: "start a watcher",
          model: "sonnet",
          sessionId: "session-lock",
          resume: false,
          signal: controller.signal,
          mcpConfigPath: path.join(directory, "mcp.json"),
          native,
          command: {
            executable: process.execPath,
            args: [fakeCli, "--fake-pid-file", pidFile],
          },
          onEvent: async (event) => {
            if (event.type !== "assistant") return;
            await writeFile(lock, "");
            if (!aborts) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
            controller.abort();
          },
          onControlRequest: async (request) =>
            request.subtype === "can_use_tool"
              ? { behavior: "allow", updatedInput: request.input }
              : {},
        }).catch((error) => {
          if (!aborts) throw error;
        });
        // After the result no tool is running, so the lock belongs to
        // another program, such as an editor.
        expect(existsSync(lock)).toBe(!aborts);
      } finally {
        Object.defineProperty(process, "platform", platform);
        vi.mocked(treeKill).mockReset();
        const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
        if (pid && isAlive(pid)) {
          process.kill(pid);
          await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
            timeout: 5_000,
            interval: 100,
          });
        }
      }
    },
    30_000,
  );

  it.each([
    { cli: "a CLI that answers", flags: [], killed: false },
    {
      cli: "a CLI that carries on",
      flags: ["--fake-ignore-interrupt"],
      killed: true,
    },
    { cli: "a stuck CLI", flags: ["--fake-hang-on-interrupt"], killed: true },
    {
      cli: "a stuck CLI that survives the first kill",
      flags: ["--fake-hang-on-interrupt"],
      killed: true,
      firstKillFails: true,
    },
  ])(
    "on Windows, asks the CLI to end its command before killing it: $cli",
    async ({ flags, killed, firstKillFails }) => {
      const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
      directories.push(directory);
      const pidFile = path.join(directory, "background.pid");
      const escapedPidFile = path.join(directory, "escaped.pid");
      const controller = new AbortController();
      const answers: string[] = [];
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      vi.mocked(treeKill).mockClear();
      // tree-kill would run taskkill, which only Windows has.
      if (process.platform !== "win32")
        vi.mocked(treeKill).mockImplementation((pid) => {
          process.kill(pid, "SIGKILL");
        });
      if (firstKillFails) vi.mocked(treeKill).mockImplementationOnce(() => {});
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        await runClaudeTurn({
          cwd: directory,
          prompt: "run a script",
          model: "sonnet",
          sessionId: "session-interrupt",
          resume: false,
          signal: controller.signal,
          mcpConfigPath: path.join(directory, "mcp.json"),
          native,
          command: {
            executable: process.execPath,
            args: [
              fakeCli,
              "--fake-pid-file",
              pidFile,
              "--fake-escaped-pid-file",
              escapedPidFile,
              ...flags,
            ],
          },
          onEvent: async (event) => {
            if (event.type === "user") answers.push(JSON.stringify(event));
          },
          onControlRequest: async (request) => {
            // The user presses Stop while the CLI waits for this answer.
            controller.abort();
            return { behavior: "allow", updatedInput: request.input };
          },
        });
        expect(vi.mocked(treeKill).mock.calls.length > 0).toBe(killed);
        // Killing the process tree cannot reach the command.
        await vi.waitFor(
          async () =>
            expect(
              isAlive(Number(await readFile(escapedPidFile, "utf8"))),
            ).toBe(killed),
          { timeout: 5_000, interval: 100 },
        );
        // A stopped turn never lets a waiting tool start.
        expect(answers.join()).not.toContain("permission: allow");
      } finally {
        Object.defineProperty(process, "platform", platform);
        vi.mocked(treeKill).mockReset();
        for (const file of [pidFile, escapedPidFile]) {
          const pid = Number(await readFile(file, "utf8").catch(() => ""));
          if (!pid || !isAlive(pid)) continue;
          process.kill(pid);
          await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
            timeout: 5_000,
            interval: 100,
          });
        }
      }
    },
    30_000,
  );

  it.each([
    { from: "an open window", stopsFirst: false },
    { from: "a turn its closed window already stopped", stopsFirst: true },
  ])(
    "on Windows, waits for the CLI to end its command when Dyad quits: $from",
    async ({ stopsFirst }) => {
      const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
      directories.push(directory);
      const pidFile = path.join(directory, "background.pid");
      const escapedPidFile = path.join(directory, "escaped.pid");
      const controller = new AbortController();
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      // Quitting is final, so it gets its own copy of the module.
      vi.resetModules();
      const runtime = await import("./runtime");
      vi.mocked(treeKill).mockClear();
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        const turn = {
          cwd: directory,
          prompt: "run a script",
          model: "sonnet",
          sessionId: "session-quit",
          resume: false,
          signal: controller.signal,
          mcpConfigPath: path.join(directory, "mcp.json"),
          native,
          command: {
            executable: process.execPath,
            args: [
              fakeCli,
              "--fake-pid-file",
              pidFile,
              "--fake-escaped-pid-file",
              escapedPidFile,
            ],
          },
          onEvent: async () => {},
        };
        let quit: Promise<void> | undefined;
        await runtime.runClaudeTurn({
          ...turn,
          onControlRequest: async (request: CliControlRequest) => {
            if (stopsFirst) controller.abort();
            quit = runtime.stopNativeClaudeTurnsForShutdown();
            return { behavior: "allow", updatedInput: request.input };
          },
        });
        expect(quit).toBeDefined();
        await quit;
        expect(treeKill).not.toHaveBeenCalled();
        await vi.waitFor(
          async () =>
            expect(
              isAlive(Number(await readFile(escapedPidFile, "utf8"))),
            ).toBe(false),
          { timeout: 5_000, interval: 100 },
        );
        // No turn starts while Dyad quits.
        await expect(runtime.runClaudeTurn(turn)).rejects.toThrow();
      } finally {
        Object.defineProperty(process, "platform", platform);
        for (const file of [pidFile, escapedPidFile]) {
          const pid = Number(await readFile(file, "utf8").catch(() => ""));
          if (!pid || !isAlive(pid)) continue;
          process.kill(pid);
          await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
            timeout: 5_000,
            interval: 100,
          });
        }
      }
    },
    30_000,
  );

  it("reads the CLI's last output while a slow handler holds it back", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const pidFile = path.join(directory, "background.pid");
    const seen: string[] = [];
    let slowed = false;
    try {
      // The CLI exits right after its result while a child keeps the
      // output open, and handling the burst before the result takes longer
      // than the 5 s wait.
      await runClaudeTurn({
        cwd: directory,
        prompt: "start a watcher",
        model: "sonnet",
        sessionId: "session-burst",
        resume: false,
        signal: new AbortController().signal,
        mcpConfigPath: path.join(directory, "mcp.json"),
        native,
        command: {
          executable: process.execPath,
          args: [
            fakeCli,
            "--fake-pid-file",
            pidFile,
            "--fake-exit-after-result",
            "--fake-child-holds-output",
            "--fake-burst-before-result",
          ],
        },
        onEvent: async (event) => {
          seen.push(event.type);
          if (event.subtype === "fake_burst" && !slowed) {
            slowed = true;
            await new Promise((resolve) => setTimeout(resolve, 6_000));
          }
        },
        onControlRequest: async (request) =>
          request.subtype === "can_use_tool"
            ? { behavior: "allow", updatedInput: request.input }
            : {},
      });
      expect(seen).toContain("result");
    } finally {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid && isAlive(pid)) {
        process.kill(pid);
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
          timeout: 5_000,
          interval: 100,
        });
      }
    }
  }, 30_000);

  it("settles a stopped turn only after its running hook handlers finish", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const abort = new AbortController();
    let handlerDone = false;
    await runClaudeTurn({
      cwd: directory,
      prompt: "start a watcher",
      model: "sonnet",
      sessionId: "session-drain",
      resume: false,
      signal: abort.signal,
      mcpConfigPath: path.join(directory, "mcp.json"),
      native,
      command: { executable: process.execPath, args: [fakeCli] },
      onEvent: async () => {},
      onControlRequest: async (request) => {
        if (request.subtype === "can_use_tool")
          return { behavior: "allow", updatedInput: request.input };
        if (request.callback_id === "post") {
          // The user stops the turn while a PostToolUse hook is still working.
          abort.abort();
          await new Promise((resolve) => setTimeout(resolve, 500));
          handlerDone = true;
        }
        return {};
      },
    });
    expect(handlerDone).toBe(true);
  });

  it("ignores a permission request read after the CLI exited", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    let asked = 0;
    const turn = runClaudeTurn({
      cwd: directory,
      prompt: "start a watcher",
      model: "sonnet",
      sessionId: "session-late-request",
      resume: false,
      signal: new AbortController().signal,
      mcpConfigPath: path.join(directory, "mcp.json"),
      native,
      command: {
        executable: process.execPath,
        args: [fakeCli, "--fake-exit-after-permission-request"],
      },
      // Still saving the first event when the CLI exits.
      onEvent: async (event) => {
        if (event.type === "system")
          await new Promise((resolve) => setTimeout(resolve, 300));
      },
      // An approval card waits for the user until it is cancelled.
      onControlRequest: () => {
        asked++;
        return new Promise(() => {});
      },
    }).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    const outcome = await Promise.race([
      turn,
      new Promise((resolve) => setTimeout(() => resolve("timed out"), 5_000)),
    ]);
    expect(outcome).toBe("resolved");
    expect(asked).toBe(0);
  }, 15_000);

  it("does not start the turn when the CLI rejects Dyad's hooks", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const events: CliEvent[] = [];
    let asked = 0;
    await expect(
      runClaudeTurn({
        cwd: directory,
        prompt: "start a watcher",
        model: "sonnet",
        sessionId: "session-rejected-hooks",
        resume: false,
        signal: new AbortController().signal,
        mcpConfigPath: path.join(directory, "mcp.json"),
        native,
        command: {
          executable: process.execPath,
          args: [fakeCli, "--fake-reject-hooks"],
        },
        onEvent: async (event) => {
          events.push(event);
        },
        onControlRequest: async () => {
          asked++;
          return {};
        },
      }),
    ).rejects.toThrow(/did not accept Dyad's checks.*hooks must map/);
    expect(events).toEqual([]);
    expect(asked).toBe(0);
  }, 30_000);

  it("does not wait forever for the CLI to confirm Dyad's hooks", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const events: CliEvent[] = [];
    await expect(
      runClaudeTurn({
        cwd: directory,
        prompt: "start a watcher",
        model: "sonnet",
        sessionId: "session-silent-cli",
        resume: false,
        signal: new AbortController().signal,
        mcpConfigPath: path.join(directory, "mcp.json"),
        native: { ...native, hookConfirmationTimeoutMs: 300 },
        command: {
          executable: process.execPath,
          args: [fakeCli, "--fake-ignore-initialize"],
        },
        onEvent: async (event) => {
          events.push(event);
        },
      }),
    ).rejects.toThrow(/did not confirm Dyad's checks/);
    expect(events).toEqual([]);
  }, 30_000);

  it("returns an error response when a control handler fails", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-cli-"));
    directories.push(directory);
    const events: CliEvent[] = [];
    await runClaudeTurn({
      cwd: directory,
      prompt: "start a watcher",
      model: "sonnet",
      sessionId: "session-2",
      resume: false,
      signal: new AbortController().signal,
      mcpConfigPath: path.join(directory, "mcp.json"),
      native,
      command: { executable: process.execPath, args: [fakeCli] },
      onEvent: async (event) => {
        events.push(event);
      },
      onControlRequest: async (request) => {
        if (request.subtype === "can_use_tool")
          throw new Error("approval failed");
        return {};
      },
    });
    // The fake reports what it received; an error response has no behavior.
    expect(JSON.stringify(events.find((e) => e.type === "user"))).toContain(
      "permission: none",
    );
  }, 30_000);
});

describe("native harness CLI version gate", () => {
  it("requires the verified CLI version and rejects unknown versions", async () => {
    const { isNativeHarnessVersionSupported, NATIVE_HARNESS_MIN_VERSION } =
      await import("./runtime");
    expect(isNativeHarnessVersionSupported(NATIVE_HARNESS_MIN_VERSION)).toBe(
      true,
    );
    expect(isNativeHarnessVersionSupported("2.1.400")).toBe(true);
    expect(isNativeHarnessVersionSupported("3.0.0")).toBe(true);
    expect(isNativeHarnessVersionSupported("2.1.324")).toBe(false);
    expect(isNativeHarnessVersionSupported("2.0.999")).toBe(false);
    expect(isNativeHarnessVersionSupported("unknown")).toBe(false);
    expect(isNativeHarnessVersionSupported(null)).toBe(false);
  });
});

describe("stale Git index locks after a hard stop", () => {
  it("removes a lock left by a killed Git command but not a newer one", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-lock-"));
    directories.push(directory);
    await mkdir(path.join(directory, ".git"));
    const lock = path.join(directory, ".git", "index.lock");
    await writeFile(lock, "");
    const created = new Date(Date.now() - 10_000);
    await utimes(lock, created, created);
    // Created after the stop: a live Git command holds it.
    expect(
      await removeStaleGitIndexLock(directory, created.getTime() - 1),
    ).toBe(false);
    // Created before the turn started: another Git command's.
    expect(
      await removeStaleGitIndexLock(
        directory,
        Date.now(),
        created.getTime() + 1,
      ),
    ).toBe(false);
    expect(await removeStaleGitIndexLock(directory, Date.now())).toBe(true);
    await expect(readFile(lock)).rejects.toThrow();
    // Nothing to do without a lock.
    expect(await removeStaleGitIndexLock(directory, Date.now())).toBe(false);
  });

  it("finds the lock of a chat worktree and of a nested app", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dyad-native-lock-"));
    directories.push(directory);
    const old = new Date(Date.now() - 10_000);
    const lockIn = async (gitDir: string) => {
      await mkdir(gitDir, { recursive: true });
      const lock = path.join(gitDir, "index.lock");
      await writeFile(lock, "");
      await utimes(lock, old, old);
      return lock;
    };
    // A worktree's .git is a file pointing into the app's repository.
    const repo = path.join(directory, "app");
    await mkdir(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const worktree = path.join(directory, "chat-1");
    await mkdir(worktree);
    const worktreeGitDir = path.join(repo, ".git", "worktrees", "chat-1");
    const worktreeLock = await lockIn(worktreeGitDir);
    await writeFile(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/x\n");
    await writeFile(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    expect(await removeStaleGitIndexLock(worktree, Date.now())).toBe(true);
    await expect(readFile(worktreeLock)).rejects.toThrow();
    // A nested app's repository is in a parent folder.
    const nested = path.join(repo, "packages", "web");
    await mkdir(nested, { recursive: true });
    const repoLock = await lockIn(path.join(repo, ".git"));
    expect(await removeStaleGitIndexLock(nested, Date.now())).toBe(true);
    await expect(readFile(repoLock)).rejects.toThrow();
  });
});
