// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  createNativeMutationTracker,
  type NativeMutationTrackerDeps,
} from "./mutation_tracker";

function setup(
  options: { supabase?: boolean; repairRepositoryPath?: string } = {},
) {
  const git = { head: "c0", tree: "clean" };
  const ctx = {
    appPath: "/apps/demo",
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
  } satisfies Record<keyof NativeMutationTrackerDeps, unknown>;
  const tracker = createNativeMutationTracker(
    ctx as never,
    deps as unknown as NativeMutationTrackerDeps,
  );
  return { git, ctx, deps, tracker };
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

  it("counts a shell command only when it changed something", async () => {
    const { git, deps, tracker } = setup();
    await tracker.start();
    await tracker.afterTool("Bash", { command: "ls" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
    git.tree = "codemod";
    await tracker.afterTool("Bash", { command: "npx codemod" });
    await tracker.afterTool("Bash", { command: "git status" });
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

  it("ignores edits outside the app", async () => {
    const { deps, tracker } = setup();
    await tracker.start();
    await tracker.afterTool("Write", { file_path: "/tmp/scratch.txt" });
    await tracker.afterTool("Read", { file_path: "src/App.tsx" });
    expect(deps.trackMutation).not.toHaveBeenCalled();
  });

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
