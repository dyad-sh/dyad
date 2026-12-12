import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exec } from "dugite";
import type { BufferedProcessOptions } from "@/ipc/utils/buffered_process";
import { appOperationCoordinator } from "@/ipc/services/app_operation_coordinator";
import type { AgentContext } from "./types";

const mocks = vi.hoisted(() => ({
  cloudSync: vi.fn(),
  loggerWarn: vi.fn(),
  runBufferedProcess: vi.fn(),
  deleteSupabaseFunction: vi.fn(),
}));

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      log: vi.fn(),
      warn: mocks.loggerWarn,
    }),
  },
}));

vi.mock("@/ipc/utils/buffered_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ipc/utils/buffered_process")>()),
  runBufferedProcess: mocks.runBufferedProcess,
}));

vi.mock("@/ipc/utils/cloud_sandbox_provider", () => ({
  queueCloudSandboxSnapshotSync: mocks.cloudSync,
}));

vi.mock("@/supabase_admin/supabase_management_client", () => ({
  deleteSupabaseFunction: mocks.deleteSupabaseFunction,
}));

import {
  isPreCommitHookAvailable,
  runPreCommitTool,
  scheduleHookGeneratedFileSideEffects,
} from "./run_pre_commit";
import { MAX_PRE_COMMIT_RUNS_PER_TURN } from "./turn_tool_budgets";

const tempDirs: string[] = [];

async function makeRepo(options?: {
  hook?: boolean;
  executable?: boolean;
  hooksPath?: string;
}): Promise<string> {
  const repo = await mkdtemp(path.join(os.tmpdir(), "dyad-pre-commit-"));
  tempDirs.push(repo);
  const initialized = await exec(["init"], repo);
  expect(initialized.exitCode).toBe(0);

  if (options?.hooksPath) {
    const configured = await exec(
      ["config", "core.hooksPath", options.hooksPath],
      repo,
    );
    expect(configured.exitCode).toBe(0);
  }

  if (options?.hook) {
    const hookDir = options.hooksPath
      ? path.join(repo, options.hooksPath)
      : path.join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, "pre-commit");
    await writeFile(hookPath, "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") {
      await chmod(hookPath, options.executable === false ? 0o644 : 0o755);
    }
  }

  return repo;
}

function context(appPath: string, overrides: Partial<AgentContext> = {}) {
  return {
    appId: 42,
    appPath,
    isSharedModulesChanged: false,
    sharedServerModulePaths: [],
    pendingFunctionDeploys: [],
    supabaseProjectId: null,
    fileMutationCount: 1,
    preCommitHookAvailable: true,
    onXmlStream: vi.fn(),
    onXmlComplete: vi.fn(),
    ...overrides,
  } as AgentContext;
}

function processResult(overrides = {}) {
  return {
    code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    aborted: false,
    timedOut: false,
    ...overrides,
  };
}

function emitStdout(options: BufferedProcessOptions, value: string): void {
  options.onStdout?.(value, {} as never);
  options.onStdoutBytes?.(Buffer.from(value), {} as never);
}

describe("isPreCommitHookAvailable", () => {
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        }),
      ),
    );
  });

  it("returns false when Git only resolves the default missing hook path", async () => {
    expect(await isPreCommitHookAvailable(await makeRepo())).toBe(false);
  });

  it("detects an executable hook in Git's default hooks directory", async () => {
    expect(await isPreCommitHookAvailable(await makeRepo({ hook: true }))).toBe(
      true,
    );
  });

  it("respects a configured core.hooksPath", async () => {
    const repo = await makeRepo({ hook: true, hooksPath: ".custom-hooks" });
    expect(await isPreCommitHookAvailable(repo)).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "ignores a non-executable hook",
    async () => {
      const repo = await makeRepo({ hook: true, executable: false });
      expect(await isPreCommitHookAvailable(repo)).toBe(false);
    },
  );
});

describe("runPreCommitTool", () => {
  let repo: string;
  let hookRuns: number;
  let hookChangesFiles: boolean;
  let stagedChanges: boolean;
  let hookResults: ReturnType<typeof processResult>[];

  beforeEach(async () => {
    vi.clearAllMocks();
    repo = await makeRepo({ hook: true });
    hookRuns = 0;
    hookChangesFiles = false;
    stagedChanges = true;
    hookResults = [];
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult();
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
          return hookResults.shift() ?? processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: stagedChanges ? 1 : 0 });
        }
        emitStdout(
          options,
          hookChangesFiles ? `fingerprint-${hookRuns}` : "fingerprint",
        );
        return processResult();
      },
    );
  });

  it("is registered only when hook detection enabled it for the turn", () => {
    expect(
      runPreCommitTool.isDiscoverable?.(
        context(repo, {
          preCommitHookAvailable: true,
        }),
      ),
    ).toBe(true);
    expect(
      runPreCommitTool.isDiscoverable?.(
        context(repo, {
          preCommitHookAvailable: false,
        }),
      ),
    ).toBe(false);
  });

  it("is allowed by default", () => {
    expect(runPreCommitTool.defaultConsent).toBe("always");
  });

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        }),
      ),
    );
  });

  it("does not run when the staged Git snapshot is clean", async () => {
    stagedChanges = false;
    const ctx = context(repo, { fileMutationCount: 0 });

    const result = await runPreCommitTool.execute({}, ctx);

    expect(result).toContain("staged Git snapshot has no changes");
    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["add", "--", "."], cwd: repo }),
    );
    expect(hookRuns).toBe(0);
  });

  it("verifies a dirty staged snapshot without a turn-scoped mutation", async () => {
    const result = await runPreCommitTool.execute(
      {},
      context(repo, { fileMutationCount: 0 }),
    );

    expect(result).toContain("Pre-commit passed");
    expect(hookRuns).toBe(1);
  });

  it("stages files, returns hook errors, and refuses an unchanged retry", async () => {
    hookResults.push(processResult({ code: 1, stderr: "lint failed" }));
    const ctx = context(repo);

    const first = await runPreCommitTool.execute({}, ctx);
    const second = await runPreCommitTool.execute({}, ctx);

    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["add", "--", "."], cwd: repo }),
    );
    expect(first).toContain("lint failed");
    expect(second).toContain("staged Git snapshot has not changed");
    expect(hookRuns).toBe(1);
  });

  it("disables repository fsmonitor while fingerprinting", async () => {
    await runPreCommitTool.execute({}, context(repo));

    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.arrayContaining(["-c", "core.fsmonitor=false", "status"]),
      }),
    );
  });

  it("disables textconv while fingerprinting repository bytes", async () => {
    await runPreCommitTool.execute({}, context(repo));

    const fingerprintDiffCalls = mocks.runBufferedProcess.mock.calls.filter(
      (call) => (call[0] as BufferedProcessOptions).args?.includes("--binary"),
    );
    expect(fingerprintDiffCalls.length).toBeGreaterThan(0);
    for (const call of fingerprintDiffCalls) {
      const options = call[0] as BufferedProcessOptions;
      expect(options.args).toContain("--no-textconv");
    }
  });

  it("waits for staging and hook processes to close after force-kill", async () => {
    await runPreCommitTool.execute({}, context(repo));

    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["add", "--", "."],
        waitForCloseAfterForceKill: true,
      }),
    );
    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.arrayContaining(["hook", "run", "pre-commit"]),
        waitForCloseAfterForceKill: true,
      }),
    );
  });

  it("uses Dyad's package-manager environment for hooks", async () => {
    vi.stubEnv("COREPACK_ENABLE_PROJECT_SPEC", "1");
    try {
      await runPreCommitTool.execute({}, context(repo));

      expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
        expect.objectContaining({
          args: expect.arrayContaining(["hook", "run", "pre-commit"]),
          env: expect.objectContaining({
            COREPACK_ENABLE_PROJECT_SPEC: "0",
            COREPACK_ENABLE_STRICT: "0",
            npm_config_package_manager_strict: "false",
            npm_config_pm_on_fail: "ignore",
          }),
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("allows a follow-up run when Git fingerprinting fails", async () => {
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.includes("hook")) {
          hookRuns++;
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (options.args?.[0] === "-c") {
          return processResult({ code: 1 });
        }
        emitStdout(options, "fingerprint");
        return processResult();
      },
    );
    const ctx = context(repo);

    const first = await runPreCommitTool.execute({}, ctx);
    const second = await runPreCommitTool.execute({}, ctx);

    expect(first).toContain(
      "could not determine whether the hook changed files",
    );
    expect(second).not.toContain("no files have changed");
    expect(hookRuns).toBe(2);
    expect(mocks.loggerWarn).toHaveBeenCalled();
    expect(mocks.cloudSync).toHaveBeenCalledWith({
      appId: 42,
      fullSync: true,
    });
  });

  it("reports a clean pass and refuses an unchanged rerun", async () => {
    hookResults.push(processResult({ stdout: "checks passed" }));
    const ctx = context(repo);

    const first = await runPreCommitTool.execute({}, ctx);
    const second = await runPreCommitTool.execute({}, ctx);

    expect(first).toContain("Pre-commit passed");
    expect(first).toContain("checks passed");
    expect(second).toContain("last pre-commit run passed");
    expect(hookRuns).toBe(1);
  });

  it("allows a retry when the hook itself changes files", async () => {
    hookChangesFiles = true;
    hookResults.push(
      processResult({ code: 1, stderr: "formatted files" }),
      processResult(),
    );
    const onWorkspaceMutation = vi.fn();
    const ctx = context(repo, { onWorkspaceMutation });

    await runPreCommitTool.execute({}, ctx);
    const second = await runPreCommitTool.execute({}, ctx);

    expect(ctx.fileMutationCount).toBe(3);
    expect(ctx.mutationCount).toBe(2);
    expect(ctx.workspaceMutated).toBe(true);
    expect(onWorkspaceMutation).toHaveBeenCalledWith(true);
    expect(second).toContain("passed, but the hook changed files");
    expect(hookRuns).toBe(2);
    expect(mocks.cloudSync).toHaveBeenCalledWith({
      appId: 42,
      fullSync: true,
    });
  });

  it("queues Supabase function paths changed in the hook for redeployment", async () => {
    await mkdir(path.join(repo, "supabase", "functions", "hello"), {
      recursive: true,
    });
    await writeFile(
      path.join(repo, "supabase", "functions", "hello", "index.ts"),
      "export {};\n",
    );
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult();
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          emitStdout(
            options,
            "supabase/functions/hello/index.ts\0supabase/functions/_shared/util.ts\0",
          );
          return processResult();
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );
    const ctx = context(repo, { supabaseProjectId: "project-id" });

    await runPreCommitTool.execute({}, ctx);

    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
    expect(ctx.isSharedModulesChanged).toBe(true);
    expect(ctx.sharedServerModulePaths).toEqual([
      "supabase/functions/_shared/util.ts",
    ]);
    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  async function mockHookRemovingFunction() {
    const removedEntryPoint = path.join(
      repo,
      "supabase",
      "functions",
      "removed",
      "index.ts",
    );
    await mkdir(path.dirname(removedEntryPoint), { recursive: true });
    await writeFile(removedEntryPoint, "export {};\n");
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult();
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
          await rm(removedEntryPoint);
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          emitStdout(options, "supabase/functions/removed/index.ts\0");
          return processResult();
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );
  }

  it("deletes hook-removed Supabase functions after releasing the pre-commit claim", async () => {
    await mockHookRemovingFunction();
    let acquiredConflictingClaim = false;
    mocks.deleteSupabaseFunction.mockImplementationOnce(async () => {
      // Real deletion admits a same-app deployment claim; inside the
      // pre-commit claim this would never be admitted.
      await appOperationCoordinator.run(
        {
          appId: 42,
          operation: "deploy",
          resources: ["repository", "provider"],
        },
        async () => {
          acquiredConflictingClaim = true;
        },
      );
    });
    const ctx = context(repo, {
      supabaseProjectId: "project-id",
      supabaseOrganizationSlug: "org-slug",
      pendingFunctionDeploys: ["removed"],
    });

    await runPreCommitTool.execute({}, ctx);

    expect(mocks.deleteSupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 42,
        supabaseProjectId: "project-id",
        functionName: "removed",
        organizationSlug: "org-slug",
      }),
    );
    expect(acquiredConflictingClaim).toBe(true);
    expect(ctx.pendingFunctionDeletes).toEqual([]);
    expect(ctx.pendingFunctionDeploys).toEqual([]);
  });

  it("keeps a failed hook-removal deletion queued for turn finalization", async () => {
    await mockHookRemovingFunction();
    mocks.deleteSupabaseFunction.mockRejectedValueOnce(new Error("offline"));
    const ctx = context(repo, {
      supabaseProjectId: "project-id",
      supabaseOrganizationSlug: "org-slug",
    });

    await runPreCommitTool.execute({}, ctx);

    expect(ctx.pendingFunctionDeletes).toEqual(["removed"]);
  });

  it("keeps removed remote functions when pruning is disabled", async () => {
    const removedEntryPoint = path.join(
      repo,
      "supabase",
      "functions",
      "removed",
      "index.ts",
    );
    await mkdir(path.dirname(removedEntryPoint), { recursive: true });
    await writeFile(removedEntryPoint, "export {};\n");
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") return processResult();
        if (options.args?.includes("hook")) {
          hookRuns++;
          await rm(removedEntryPoint);
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          emitStdout(options, "supabase/functions/removed/index.ts\0");
          return processResult();
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );
    const ctx = context(repo, {
      supabaseProjectId: "project-id",
      skipPruneEdgeFunctions: true,
      pendingFunctionDeploys: ["removed"],
    });

    const result = await runPreCommitTool.execute({}, ctx);

    expect(result).toContain("Keep extra Supabase edge functions");
    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
    expect(ctx.pendingFunctionDeploys).toEqual(["removed"]);
  });

  it("ignores reserved underscore-prefixed Supabase directories", async () => {
    const reservedEntryPoint = path.join(
      repo,
      "supabase",
      "functions",
      "_utils",
      "index.ts",
    );
    await mkdir(path.dirname(reservedEntryPoint), { recursive: true });
    await writeFile(reservedEntryPoint, "export {};\n");
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") return processResult();
        if (options.args?.includes("hook")) {
          hookRuns++;
          await rm(reservedEntryPoint);
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          emitStdout(options, "supabase/functions/_utils/index.ts\0");
          return processResult();
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );

    await runPreCommitTool.execute(
      {},
      context(repo, { supabaseProjectId: "project-id" }),
    );

    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("does not reconcile remote functions after a timed-out hook", async () => {
    const removedEntryPoint = path.join(
      repo,
      "supabase",
      "functions",
      "removed",
      "index.ts",
    );
    await mkdir(path.dirname(removedEntryPoint), { recursive: true });
    await writeFile(removedEntryPoint, "export {};\n");
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") return processResult();
        if (options.args?.includes("hook")) {
          hookRuns++;
          await rm(removedEntryPoint);
          return processResult({ code: 124, timedOut: true });
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );

    const result = await runPreCommitTool.execute(
      {},
      context(repo, { supabaseProjectId: "project-id" }),
    );

    expect(result).toContain("hook did not complete");
    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("does not repeat a Supabase function deletion that preceded the hook", async () => {
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult();
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          emitStdout(options, "supabase/functions/removed/index.ts\0");
          return processResult();
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );

    await runPreCommitTool.execute(
      {},
      context(repo, { supabaseProjectId: "project-id" }),
    );

    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("surfaces changed-path scan uncertainty without redeploying every function", async () => {
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult();
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
          return processResult();
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        if (
          options.args?.includes("--name-only") ||
          options.args?.includes("ls-files")
        ) {
          return processResult({ code: 1 });
        }
        emitStdout(options, `fingerprint-${hookRuns}`);
        return processResult();
      },
    );
    const ctx = context(repo, { supabaseProjectId: "project-id" });

    const result = await runPreCommitTool.execute({}, ctx);

    expect(result).toContain("skipped automatic function reconciliation");
    expect(ctx.isSharedModulesChanged).toBe(false);
    expect(ctx.pendingFunctionDeploys).toEqual([]);
    expect(mocks.deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("counts timed-out runs and enforces the per-turn limit", async () => {
    hookResults.push(processResult({ code: 124, timedOut: true }));
    const ctx = context(repo, {
      preCommitRunCount: MAX_PRE_COMMIT_RUNS_PER_TURN - 1,
    });

    const timedOut = await runPreCommitTool.execute({}, ctx);
    ctx.fileMutationCount = (ctx.fileMutationCount ?? 0) + 1;
    const limited = await runPreCommitTool.execute({}, ctx);

    expect(timedOut).toContain("exceeded 10 minutes");
    expect(limited).toContain(
      `already run ${MAX_PRE_COMMIT_RUNS_PER_TURN} times`,
    );
    expect(hookRuns).toBe(1);
  });

  it("does not consume a run when the hook process cannot start", async () => {
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.includes("hook")) {
          throw new Error("spawn failed");
        }
        if (options.args?.includes("--quiet")) {
          return processResult({ code: 1 });
        }
        emitStdout(options, "fingerprint");
        return processResult();
      },
    );
    const ctx = context(repo);

    const result = await runPreCommitTool.execute({}, ctx);

    expect(result).toContain("did not consume a run");
    expect(ctx.preCommitRunCount).toBe(0);
    expect(ctx.preCommitFileMutationCountAtLastRun).toBeUndefined();
  });

  it("bounds staging and does not start the hook when staging times out", async () => {
    mocks.runBufferedProcess.mockImplementation(
      async (options: BufferedProcessOptions) => {
        if (options.args?.[0] === "add") {
          return processResult({ code: 124, timedOut: true });
        }
        if (options.args?.includes("hook")) {
          hookRuns++;
        }
        return processResult();
      },
    );
    const ctx = context(repo);

    const result = await runPreCommitTool.execute({}, ctx);

    expect(result).toContain("Staging the workspace exceeded 1 minute");
    expect(ctx.preCommitRunCount).toBeUndefined();
    expect(hookRuns).toBe(0);
  });

  it("serializes the complete hook run with other repository operations", async () => {
    let releaseRepository!: () => void;
    const repositoryBlocker = appOperationCoordinator.run(
      {
        appId: 99,
        operation: "test-repository-blocker",
        resources: ["repository"],
      },
      () =>
        new Promise<void>((resolve) => {
          releaseRepository = resolve;
        }),
    );
    const pendingRun = runPreCommitTool.execute(
      {},
      context(repo, { appId: 99 }),
    );

    try {
      await Promise.resolve();
      expect(mocks.runBufferedProcess).not.toHaveBeenCalled();
    } finally {
      releaseRepository();
    }
    await repositoryBlocker;
    await pendingRun;

    expect(mocks.runBufferedProcess).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["add", "--", "."], cwd: repo }),
    );
    expect(hookRuns).toBe(1);
  });

  it("serializes Supabase hook side effects with provider operations", async () => {
    let releaseProvider!: () => void;
    const providerBlocker = appOperationCoordinator.run(
      {
        appId: 100,
        operation: "test-provider-blocker",
        resources: ["provider"],
      },
      () =>
        new Promise<void>((resolve) => {
          releaseProvider = resolve;
        }),
    );
    const pendingRun = runPreCommitTool.execute(
      {},
      context(repo, { appId: 100, supabaseProjectId: "project-id" }),
    );

    try {
      await Promise.resolve();
      expect(mocks.runBufferedProcess).not.toHaveBeenCalled();
    } finally {
      releaseProvider();
    }
    await providerBlocker;
    await pendingRun;

    expect(hookRuns).toBe(1);
  });

  it("executes a real hook and permits re-verification after hook changes", async () => {
    const actualBufferedProcess = await vi.importActual<
      typeof import("@/ipc/utils/buffered_process")
    >("@/ipc/utils/buffered_process");
    mocks.runBufferedProcess.mockImplementation(
      actualBufferedProcess.runBufferedProcess,
    );
    const hookPath = path.join(repo, ".git", "hooks", "pre-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\nprintf 'hook ran\\n' >> hook-output.txt\nexit 1\n",
    );
    if (process.platform !== "win32") {
      await chmod(hookPath, 0o755);
    }
    await writeFile(path.join(repo, "source.txt"), "source\n");
    const ctx = context(repo);

    const first = await runPreCommitTool.execute({}, ctx);
    const second = await runPreCommitTool.execute({}, ctx);

    expect(first).toContain("Pre-commit failed with exit code 1");
    expect(second).not.toContain("no files have changed");
    expect(ctx.preCommitRunCount).toBe(2);
    expect(await readFile(path.join(repo, "hook-output.txt"), "utf8")).toBe(
      "hook ran\nhook ran\n",
    );
  });
});

describe("scheduleHookGeneratedFileSideEffects", () => {
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100,
        }),
      ),
    );
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual<
      typeof import("@/ipc/utils/buffered_process")
    >("@/ipc/utils/buffered_process");
    mocks.runBufferedProcess.mockImplementation(actual.runBufferedProcess);
  });

  it("counts functions committed since a given commit as changed", async () => {
    const repo = await makeRepo();
    const git = async (...args: string[]) => {
      const result = await exec(
        ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        repo,
      );
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    await writeFile(path.join(repo, "README.md"), "app\n");
    await git("add", "-A");
    await git("commit", "-m", "start");
    const start = await git("rev-parse", "HEAD");
    const entry = path.join(repo, "supabase", "functions", "hello", "index.ts");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, "export {};\n");
    // Committed during the turn, so the working tree is clean again.
    await git("add", "-A");
    await git("commit", "-m", "add hello");

    const clean = context(repo, { supabaseProjectId: "project-id" });
    await scheduleHookGeneratedFileSideEffects(clean, new Set(), [], "Test");
    expect(clean.pendingFunctionDeploys).toEqual([]);

    const sinceStart = context(repo, { supabaseProjectId: "project-id" });
    await scheduleHookGeneratedFileSideEffects(
      sinceStart,
      new Set(),
      [],
      "Test",
      {
        sinceCommit: start,
      },
    );
    expect(sinceStart.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("lists changes from an app folder inside a larger repository", async () => {
    const repo = await makeRepo();
    const git = async (...args: string[]) => {
      const result = await exec(
        ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        repo,
      );
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };
    const app = path.join(repo, "packages", "web");
    const fn = (root: string, name: string) =>
      path.join(root, "supabase", "functions", name, "index.ts");
    for (const file of [
      fn(app, "edited"),
      fn(app, "staged"),
      fn(app, "committed"),
      fn(repo, "outside"),
    ]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "export {};\n");
    }
    await git("add", "-A");
    await git("commit", "-m", "start");
    const start = await git("rev-parse", "HEAD");
    await writeFile(fn(app, "committed"), "export const a = 1;\n");
    await git("commit", "-am", "during the turn");
    await writeFile(fn(app, "staged"), "export const a = 1;\n");
    await git("add", "-A");
    await writeFile(fn(app, "edited"), "export const a = 1;\n");
    // Outside the app: not this app's function.
    await writeFile(fn(repo, "outside"), "export const a = 1;\n");

    const ctx = context(app, { supabaseProjectId: "project-id" });
    await scheduleHookGeneratedFileSideEffects(
      ctx,
      new Set(["edited", "staged", "committed"]),
      [],
      "Test",
      { sinceCommit: start },
    );
    expect([...ctx.pendingFunctionDeploys].sort()).toEqual([
      "committed",
      "edited",
      "staged",
    ]);
  });
});
