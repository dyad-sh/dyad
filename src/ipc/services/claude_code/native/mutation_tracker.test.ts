// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createNativeMutationTracker,
  functionFingerprint,
  type NativeMutationTrackerDeps,
} from "./mutation_tracker";

describe("functionFingerprint", () => {
  it("changes when text moves between a file's name and its contents", async () => {
    const appPath = await mkdtemp(path.join(tmpdir(), "dyad-fingerprint-"));
    try {
      const dir = path.join(appPath, "supabase", "functions", "hello");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "a"), "bc");
      const before = await functionFingerprint(appPath, "hello");
      await unlink(path.join(dir, "a"));
      await writeFile(path.join(dir, "ab"), "c");
      const after = await functionFingerprint(appPath, "hello");
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      expect(after).not.toBe(before);
    } finally {
      await rm(appPath, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "changes when a symlinked file points at other contents",
    async () => {
      const appPath = await mkdtemp(path.join(tmpdir(), "dyad-fingerprint-"));
      try {
        const dir = path.join(appPath, "supabase", "functions", "hello");
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(appPath, "v1.ts"), "v1");
        await writeFile(path.join(appPath, "v2.ts"), "v2");
        const link = path.join(dir, "index.ts");
        await symlink(path.join(appPath, "v1.ts"), link);
        const before = await functionFingerprint(appPath, "hello");
        await unlink(link);
        await symlink(path.join(appPath, "v2.ts"), link);
        const after = await functionFingerprint(appPath, "hello");
        expect(before).toBeDefined();
        expect(after).toBeDefined();
        expect(after).not.toBe(before);
      } finally {
        await rm(appPath, { recursive: true, force: true });
      }
    },
  );
});

function setup(
  options: {
    supabase?: boolean;
    repairRepositoryPath?: string;
    appPath?: string;
  } = {},
) {
  const git = { head: "c0", tree: "clean" };
  const functionFiles: Record<string, string> = { hello: "v1" };
  const ctx = {
    appPath: options.appPath ?? "/apps/demo",
    abortSignal: new AbortController().signal,
    supabaseProjectId: options.supabase ? "proj" : null,
    pendingFunctionDeploys: [] as string[],
    pendingFunctionDeletes: [] as string[],
    isSharedModulesChanged: false,
    sharedServerModulePaths: [] as string[],
    onXmlComplete: vi.fn(),
    repairRepositoryPath: options.repairRepositoryPath,
  };
  const deps = {
    readHead: vi.fn(async () => git.head),
    fingerprint: vi.fn(async () => git.tree),
    functionEntries: vi.fn(async () => new Set(["hello"])),
    scheduleSideEffects: vi.fn(async () => undefined),
    deployFunctions: vi.fn(async () => ({ success: true })),
    trackMutation: vi.fn(),
    functionFingerprint: vi.fn(
      async (_appPath: string, name: string) => functionFiles[name],
    ),
  } satisfies Record<keyof NativeMutationTrackerDeps, unknown>;
  const tracker = createNativeMutationTracker(
    ctx as never,
    deps as unknown as NativeMutationTrackerDeps,
  );
  return { git, ctx, deps, tracker, functionFiles };
}

describe("native change tracking", () => {
  it("counts every edit, so run_tests can rerun after each fix", async () => {
    const { git, deps, tracker } = setup();
    await tracker.start();
    for (const text of ["a", "b", "c"]) {
      git.tree = text;
      await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    }
    expect(deps.trackMutation).toHaveBeenCalledTimes(3);
  });

  it("counts a shell command only when it changed something, until tests run", async () => {
    const { git, deps, tracker } = setup();
    await tracker.start();
    await tracker.afterTool("Bash", { command: "ls" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
    git.tree = "codemod";
    await tracker.afterTool("Bash", { command: "npx codemod" });
    await tracker.afterTool("Bash", { command: "git status" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });

  it("counts every shell command once tests have run, so they can rerun", async () => {
    const { git, ctx, deps, tracker } = setup();
    await tracker.start();
    Object.assign(ctx, { testRunAttempts: new Map([["e2e", {}]]) });
    // Changes only ignored files: Git sees nothing.
    await tracker.afterTool("Bash", { command: "npx prisma generate" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
    expect(deps.trackMutation).toHaveBeenLastCalledWith(ctx, false);
    // A change Git sees is counted once, as a file change.
    git.tree = "edited";
    await tracker.afterTool("Bash", { command: "npx codemod" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(2);
    expect(deps.trackMutation).toHaveBeenLastCalledWith(ctx, true);
    // Only shell commands, not the user's MCP tools.
    await tracker.afterTool("mcp__filesystem__write_file", { path: "a.ts" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(2);
  });

  it("counts every shell command once a build has run, so it can rerun", async () => {
    const { ctx, deps, tracker } = setup();
    await tracker.start();
    await tracker.afterTool("Bash", { command: "ls" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
    // A build refused before it started does not count.
    Object.assign(ctx, { buildAttemptState: { count: 0 } });
    await tracker.afterTool("Bash", { command: "ls" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
    Object.assign(ctx, { buildAttemptState: { count: 1 } });
    await tracker.afterTool("Bash", { command: "echo KEY=1 >> .env" });
    expect(deps.trackMutation).toHaveBeenCalledExactlyOnceWith(ctx, false);
    Object.assign(ctx, {
      buildAttemptState: { count: 0, mutationCountAtLastSetupFailure: 0 },
    });
    await tracker.afterTool("Bash", { command: "echo KEY=2 >> .env" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(2);
  });

  it("checks for changes after the user's own MCP tools, not Dyad's", async () => {
    const { git, deps, tracker } = setup();
    await tracker.start();
    git.tree = "edited";
    // Dyad's own tools count their changes themselves.
    await tracker.afterTool("mcp__dyad__run_build", {});
    expect(deps.trackMutation).not.toHaveBeenCalled();
    await tracker.afterTool("mcp__filesystem__write_file", { path: "a.ts" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });

  it("checks for changes after a Dyad plugin's tool", async () => {
    const { git, deps, tracker } = setup();
    await tracker.start();
    git.tree = "plugin edit";
    await tracker.afterTool("mcp__dyad__filesystem__write_file", {});
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });

  it("sees a change Claude committed itself and scans files since the start", async () => {
    const { git, deps, tracker } = setup({ supabase: true });
    await tracker.start();
    // The tree is clean again after the commit; only HEAD moved.
    git.head = "c1";
    await tracker.afterTool("Bash", { command: "git commit -am fix" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
    expect(deps.scheduleSideEffects).toHaveBeenCalledWith(
      expect.anything(),
      new Set(["hello"]),
      [],
      "Claude Code",
      { sinceCommit: "c0" },
    );
  });

  it("does not count pre-commit's staging as an edit, but checks its files", async () => {
    const { git, ctx, deps, tracker } = setup();
    await tracker.start();
    git.tree = "edited";
    await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
    git.tree = "staged";
    Object.assign(ctx, { preCommitGitStateFingerprintAtLastRun: "staged" });
    await tracker.afterPreCommit();
    tracker.markDirty();
    await tracker.flush();
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
    expect(deps.scheduleSideEffects).toHaveBeenCalledTimes(2);
  });

  it("counts an edit made after pre-commit took its snapshot", async () => {
    const { git, ctx, deps, tracker } = setup();
    await tracker.start();
    Object.assign(ctx, { preCommitGitStateFingerprintAtLastRun: "staged" });
    git.tree = "staged, then edited";
    await tracker.afterPreCommit();
    tracker.markDirty();
    await tracker.flush();
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });

  it("ignores edits outside the app", async () => {
    const { deps, tracker } = setup();
    await tracker.start();
    await tracker.afterTool("Write", { file_path: "/tmp/scratch.txt" });
    await tracker.afterTool("Read", { file_path: "src/App.tsx" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "counts edits spelled with the real path of a symlinked app folder",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "dyad-tracker-"));
      try {
        await mkdir(path.join(root, "real", "demo"), { recursive: true });
        await symlink(path.join(root, "real"), path.join(root, "link"));
        const { deps, tracker } = setup({
          appPath: path.join(root, "link", "demo"),
        });
        await tracker.start();
        const cwd = await realpath(path.join(root, "real", "demo"));
        await tracker.afterTool("Edit", { file_path: path.join(cwd, "a.ts") });
        expect(deps.trackMutation).toHaveBeenCalledTimes(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("counts edits above a nested app while Dyad repairs a merge", async () => {
    const { deps, tracker } = setup({ repairRepositoryPath: "/apps" });
    await tracker.start();
    await tracker.afterTool("Edit", { file_path: "/apps/shared/x.ts" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });

  it("deploys changed Supabase functions during the turn and tells Claude", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    git.tree = "edited";
    const note = await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledWith(
      expect.objectContaining({ pendingFunctionDeploys: ["hello"] }),
    );
    expect(note).toContain("deployed the Supabase function(s) hello");
    // Deployed, so the finalizer does not deploy it again.
    expect(ctx.pendingFunctionDeploys).toEqual([]);
  });

  it("deploys an edit made while a parallel command's check is running", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (git.tree === "edited") ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    let finishCheck = () => {};
    const held = new Promise<void>((resolve) => {
      finishCheck = resolve;
    });
    // The command's check reads Git before the edit, and is slow to return.
    deps.fingerprint.mockImplementationOnce(async () => {
      const tree = git.tree;
      await held;
      return tree;
    });
    const command = tracker.afterTool("Bash", { command: "ls" });
    git.tree = "edited";
    const upload = tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    finishCheck();
    await command;
    expect(await upload).toContain("deployed the Supabase function(s) hello");
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
  });

  it("stops waiting to deploy when the hook's call ends", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    // Like deploy admission: waits for claims until its signal aborts.
    deps.deployFunctions.mockImplementationOnce(
      (({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((resolve) =>
          abortSignal.addEventListener("abort", () =>
            resolve({ success: false, error: "aborted" }),
          ),
        )) as never,
    );
    await tracker.start();
    git.tree = "edited";
    const hook = new AbortController();
    const pending = tracker.afterTool(
      "Edit",
      { file_path: "supabase/functions/hello/index.ts" },
      { signal: hook.signal },
    );
    await vi.waitFor(() => expect(deps.deployFunctions).toHaveBeenCalled());
    hook.abort();
    await pending;
    // Still queued for the end of the turn.
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("deploys a function again only when its files changed since", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    // Like Dyad's scheduler: every check queues each function still changed
    // since the turn began.
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    git.tree = "edit-1";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    git.tree = "edit-2";
    const note = await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    expect(note).toBeUndefined();
    expect(ctx.pendingFunctionDeploys).toEqual([]);
    functionFiles.hello = "v2";
    git.tree = "edit-3";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("notices when a function deployed this turn is deleted", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.functionEntries.mockResolvedValue(new Set(["hello"]));
    // The tracker keeps adding to the same set, so copy it at each call.
    const baselines: Set<string>[] = [];
    deps.scheduleSideEffects.mockImplementation(async (...args: unknown[]) => {
      baselines.push(new Set(args[1] as Set<string>));
      if (baselines.length === 1) ctx.pendingFunctionDeploys.push("fresh");
      return undefined;
    });
    await tracker.start();
    git.tree = "created";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/fresh/index.ts",
    });
    git.tree = "deleted";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/fresh",
    });
    // The second check compares against a baseline that includes it.
    expect(baselines).toEqual([
      new Set(["hello"]),
      new Set(["hello", "fresh"]),
    ]);
  });

  it("deploys a function again when it is deleted and recreated unchanged", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let call = 0;
    deps.scheduleSideEffects.mockImplementation(async () => {
      call++;
      if (call === 2) ctx.pendingFunctionDeletes.push("hello");
      else ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    let entries = new Set(["hello"]);
    deps.functionEntries.mockImplementation(async () => entries);
    await tracker.start();
    git.tree = "deployed";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/hello/index.ts",
    });
    entries = new Set();
    git.tree = "deleted";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    entries = new Set(["hello"]);
    git.tree = "recreated";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(3);
    expect((deps.deployFunctions.mock.calls[2] as unknown[])[0]).toMatchObject({
      pendingFunctionDeploys: ["hello"],
    });
  });

  it("deploys a function again when restored after pre-commit deleted it", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    let entries = new Set(["hello"]);
    deps.functionEntries.mockImplementation(async () => entries);
    await tracker.start();
    functionFiles.hello = "v2";
    git.tree = "edited";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    // The pre-commit tool's hook removed it and Dyad deleted its deployment.
    entries = new Set();
    delete functionFiles.hello;
    git.tree = "deleted";
    await tracker.afterPreCommit();
    entries = new Set(["hello"]);
    functionFiles.hello = "v2";
    git.tree = "edited";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
    expect((deps.deployFunctions.mock.calls[1] as unknown[])[0]).toMatchObject({
      pendingFunctionDeploys: ["hello"],
    });
  });

  it("deploys a function from an earlier turn restored after pre-commit deleted it", async () => {
    const { git, deps, tracker } = setup({ supabase: true });
    // Restored as it was when the turn began: nothing shows as changed.
    deps.scheduleSideEffects.mockImplementation(async () => undefined);
    let entries = new Set(["hello"]);
    deps.functionEntries.mockImplementation(async () => entries);
    await tracker.start();
    entries = new Set();
    git.tree = "deleted";
    await tracker.afterPreCommit();
    entries = new Set(["hello"]);
    git.tree = "clean";
    await tracker.afterTool("Write", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    expect((deps.deployFunctions.mock.calls[0] as unknown[])[0]).toMatchObject({
      pendingFunctionDeploys: ["hello"],
    });
  });

  it("does not delete a function again after pre-commit deleted it", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let entries = new Set(["hello", "failed"]);
    deps.functionEntries.mockImplementation(async () => entries);
    await tracker.start();
    // Pre-commit removed both; deleting "failed" from Supabase did not work.
    entries = new Set();
    ctx.pendingFunctionDeletes.push("failed");
    await tracker.afterPreCommit();
    let baseline: string[] = [];
    deps.scheduleSideEffects.mockImplementationOnce(
      async (...args: unknown[]) => {
        baseline = [...((args[1] as Set<string> | undefined) ?? [])];
        return undefined;
      },
    );
    git.tree = "readme";
    await tracker.afterTool("Edit", { file_path: "README.md" });
    expect(baseline).toEqual(["failed"]);
  });

  it("deploys a function again when it is put back as it was", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    let call = 0;
    deps.scheduleSideEffects.mockImplementation(async () => {
      // Only the first edit shows as changed since the turn began.
      if (++call === 1) ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    functionFiles.hello = "edited";
    git.tree = "edited";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    functionFiles.hello = "v1";
    git.tree = "clean";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
    expect((deps.deployFunctions.mock.calls[1] as unknown[])[0]).toMatchObject({
      pendingFunctionDeploys: ["hello"],
    });
    // Deployed as it is now: nothing left to do.
    git.tree = "other";
    await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("deploys a deleted function again when it is put back as it was", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let call = 0;
    deps.scheduleSideEffects.mockImplementation(async () => {
      // Only the deletion shows as changed since the turn began.
      if (++call === 1) ctx.pendingFunctionDeletes.push("hello");
      return undefined;
    });
    let entries = new Set(["hello"]);
    deps.functionEntries.mockImplementation(async () => entries);
    await tracker.start();
    entries = new Set();
    git.tree = "deleted";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    entries = new Set(["hello"]);
    git.tree = "clean";
    await tracker.afterTool("Bash", { command: "git checkout ." });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
    expect((deps.deployFunctions.mock.calls[1] as unknown[])[0]).toMatchObject({
      pendingFunctionDeploys: ["hello"],
    });
    // Deployed again: nothing left to do.
    git.tree = "other";
    await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("deploys one at a time and then the latest version", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    let finishDeploy: (() => void) | undefined;
    deps.deployFunctions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDeploy = () => resolve({ success: true });
        }),
    );
    await tracker.start();
    functionFiles.hello = "v1";
    git.tree = "v1";
    const first = tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    await vi.waitFor(() => expect(finishDeploy).toBeDefined());
    functionFiles.hello = "v2";
    git.tree = "v2";
    const second = tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    // The parallel edit's deploy waits for the first one to finish.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    finishDeploy!();
    await Promise.all([first, second]);
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
    expect(ctx.pendingFunctionDeploys).toEqual([]);
  });

  it("stops waiting for an earlier deploy when the hook's call ends", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    // An upload already under way, which its signal does not stop.
    let finishDeploy: (() => void) | undefined;
    deps.deployFunctions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDeploy = () => resolve({ success: true });
        }),
    );
    await tracker.start();
    functionFiles.hello = "v1";
    git.tree = "v1";
    const first = tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    await vi.waitFor(() => expect(finishDeploy).toBeDefined());
    functionFiles.hello = "v2";
    git.tree = "v2";
    const hook = new AbortController();
    const second = tracker.afterTool(
      "Edit",
      { file_path: "supabase/functions/hello/index.ts" },
      { signal: hook.signal },
    );
    hook.abort();
    await second;
    finishDeploy!();
    await first;
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    // v2 waits for the end of the turn.
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("deploys again when a parallel edit puts back the deployed version", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    const edit = (files: string) => {
      functionFiles.hello = files;
      git.tree = files;
      return tracker.afterTool("Edit", {
        file_path: "supabase/functions/hello/index.ts",
      });
    };
    await edit("v2");
    // v3 is uploading when a parallel edit puts back v2, which was deployed.
    let finishDeploy: (() => void) | undefined;
    deps.deployFunctions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDeploy = () => resolve({ success: true });
        }),
    );
    const upload = edit("v3");
    await vi.waitFor(() => expect(finishDeploy).toBeDefined());
    const putBack = edit("v2");
    finishDeploy!();
    await Promise.all([upload, putBack]);
    // Supabase ran v3, so v2 deployed again.
    expect(deps.deployFunctions).toHaveBeenCalledTimes(3);
    expect(ctx.pendingFunctionDeploys).toEqual([]);
  });

  it("keeps a version put back by a failed command during a deploy queued", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    const put = (files: string) => {
      functionFiles.hello = files;
      git.tree = files;
    };
    put("v1");
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    let finishDeploy: (() => void) | undefined;
    deps.deployFunctions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDeploy = () => resolve({ success: true });
        }),
    );
    put("v2");
    const upload = tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    await vi.waitFor(() => expect(finishDeploy).toBeDefined());
    put("v1");
    await tracker.afterTool(
      "Bash",
      { command: "git checkout -- supabase && false" },
      { failed: true },
    );
    finishDeploy!();
    await upload;
    // Supabase runs v2, so v1 waits for the end of the turn.
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("deploys a function again when its files cannot be read", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    let call = 0;
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (++call === 1) ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    functionFiles.hello = "edited";
    git.tree = "edited";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    // Still there, but unreadable.
    delete functionFiles.hello;
    git.tree = "unreadable";
    await tracker.afterTool("Bash", { command: "chmod 000 supabase" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
    // Gone: the deletion path handles it, not a redeploy.
    deps.functionEntries.mockResolvedValue(new Set());
    git.tree = "deleted";
    await tracker.afterTool("Bash", { command: "rm -r supabase" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("keeps functions queued when some of them failed to deploy", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    deps.deployFunctions.mockResolvedValueOnce({
      success: true,
      warning: "Some Supabase functions failed to deploy: hello",
      partialFailure: true,
    } as never);
    await tracker.start();
    git.tree = "edit-1";
    const note = await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(note).toMatch(/could not deploy every.*retries at the end/s);
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
    // Not recorded as deployed: the next check deploys it again.
    git.tree = "edit-2";
    await tracker.afterTool("Edit", { file_path: "src/App.tsx" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("redeploys a function put back to its deployed version after a partial failure", async () => {
    const { git, ctx, deps, tracker, functionFiles } = setup({
      supabase: true,
    });
    deps.scheduleSideEffects.mockImplementation(async () => {
      if (!ctx.pendingFunctionDeploys.includes("hello"))
        ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    functionFiles.hello = "v2";
    git.tree = "v2";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    // v3 may have been uploaded, but another function failed.
    deps.deployFunctions.mockResolvedValueOnce({
      success: true,
      warning: "Some Supabase functions failed to deploy: other",
      partialFailure: true,
    } as never);
    functionFiles.hello = "v3";
    git.tree = "v3";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    functionFiles.hello = "v2";
    git.tree = "v2-again";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(3);
    expect(ctx.pendingFunctionDeploys).toEqual([]);
  });

  it("does not delete a function again once it is gone", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let entries = new Set(["hello"]);
    deps.functionEntries.mockImplementation(async () => entries);
    // Like Dyad's scheduler: a function the turn began with that no longer
    // exists is queued for deletion.
    deps.scheduleSideEffects.mockImplementation((async (
      _ctx: unknown,
      start: Set<string> | undefined,
    ) => {
      for (const name of start ?? [])
        if (!entries.has(name)) ctx.pendingFunctionDeletes.push(name);
      return undefined;
    }) as never);
    await tracker.start();
    entries = new Set();
    git.tree = "deleted";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    git.tree = "readme";
    await tracker.afterTool("Edit", { file_path: "README.md" });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    expect(ctx.pendingFunctionDeletes).toEqual([]);
  });

  function deleteScheduler(
    ctx: { pendingFunctionDeletes: string[] },
    deps: ReturnType<typeof setup>["deps"],
    entries: () => Set<string>,
  ) {
    deps.functionEntries.mockImplementation(async () => entries());
    deps.scheduleSideEffects.mockImplementation((async (
      _ctx: unknown,
      start: Set<string> | undefined,
    ) => {
      for (const name of start ?? [])
        if (!entries().has(name) && !ctx.pendingFunctionDeletes.includes(name))
          ctx.pendingFunctionDeletes.push(name);
      return undefined;
    }) as never);
  }

  it("still deletes a function put back before its first delete ran", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let entries = new Set(["hello"]);
    deleteScheduler(ctx, deps, () => entries);
    await tracker.start();
    // A failed command deletes it, so the delete waits.
    entries = new Set();
    git.tree = "deleted";
    await tracker.afterTool(
      "Bash",
      { command: "rm -r supabase/functions/hello && false" },
      { failed: true },
    );
    // Put back before the delete runs: Supabase keeps it.
    entries = new Set(["hello"]);
    git.tree = "clean";
    await tracker.afterTool("Bash", { command: "git checkout ." });
    entries = new Set();
    git.tree = "deleted-again";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    expect(
      (deps.deployFunctions.mock.calls.at(-1) as unknown[])[0],
    ).toMatchObject({ pendingFunctionDeletes: ["hello"] });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(2);
  });

  it("deploys a function put back while its delete was running", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let entries = new Set(["hello"]);
    deleteScheduler(ctx, deps, () => entries);
    let finishDelete: (() => void) | undefined;
    deps.deployFunctions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDelete = () => resolve({ success: true });
        }),
    );
    await tracker.start();
    entries = new Set();
    git.tree = "deleted";
    const deleting = tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    await vi.waitFor(() => expect(finishDelete).toBeDefined());
    // A parallel command puts it back, then fails.
    entries = new Set(["hello"]);
    git.tree = "clean";
    await tracker.afterTool(
      "Bash",
      { command: "git checkout . && false" },
      { failed: true },
    );
    finishDelete!();
    await deleting;
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("keeps a delete queued when Dyad cannot tell which functions exist", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    let entries = new Set(["hello"]);
    deleteScheduler(ctx, deps, () => entries);
    await tracker.start();
    entries = new Set();
    deps.functionEntries.mockImplementation(async () => undefined as never);
    git.tree = "deleted";
    await tracker.afterTool("Bash", {
      command: "rm -r supabase/functions/hello",
    });
    expect(deps.deployFunctions).toHaveBeenCalledTimes(1);
    expect(ctx.pendingFunctionDeletes).toEqual(["hello"]);
  });

  it("does not deploy after a failed command and says so", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    git.tree = "half-written";
    const note = await tracker.afterTool(
      "Bash",
      { command: "sed -i s/a/b/ supabase/functions/hello/index.ts && false" },
      { failed: true },
    );
    expect(deps.deployFunctions).not.toHaveBeenCalled();
    expect(note).toMatch(/deploys them at the end of the turn/);
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("keeps a failed deploy queued for the finalizer and shows Claude the error", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    deps.deployFunctions.mockResolvedValue({
      success: false,
      error: "Type error in index.ts",
    } as never);
    await tracker.start();
    git.tree = "broken";
    const note = await tracker.afterTool("Edit", {
      file_path: "supabase/functions/hello/index.ts",
    });
    expect(note).toMatch(/could not deploy.*Type error in index\.ts/);
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("leaves shared-module redeploys to the finalizer, like Dyad's tools", async () => {
    const { git, ctx, deps, tracker } = setup({ supabase: true });
    deps.scheduleSideEffects.mockImplementation(async () => {
      ctx.isSharedModulesChanged = true;
      ctx.pendingFunctionDeploys.push("hello");
      return undefined;
    });
    await tracker.start();
    git.tree = "shared";
    await tracker.afterTool("Edit", {
      file_path: "supabase/functions/_shared/db.ts",
    });
    expect(deps.deployFunctions).not.toHaveBeenCalled();
    expect(ctx.pendingFunctionDeploys).toEqual(["hello"]);
  });

  it("assumes a change when Git cannot tell", async () => {
    const { deps, tracker } = setup();
    await tracker.start();
    deps.fingerprint.mockResolvedValue(undefined as never);
    await tracker.afterTool("Bash", { command: "something" });
    expect(deps.trackMutation).toHaveBeenCalledTimes(1);
  });
});
