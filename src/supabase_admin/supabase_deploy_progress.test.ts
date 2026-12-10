import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deployAffectedSupabaseFunctions,
  deployAllSupabaseFunctions,
  deploySupabaseFunctions,
  type SupabaseDeployProgress,
} from "@/supabase_admin/supabase_utils";
import {
  bulkUpdateFunctions,
  deleteSupabaseFunction,
  deploySupabaseFunction,
  listSupabaseFunctions,
  withSupabaseFunctionDeployment,
} from "@/supabase_admin/supabase_management_client";
import { runSupabaseDependencyAnalysis } from "@/ipc/processors/supabase_dependency_analysis";

vi.mock(
  "@/supabase_admin/supabase_self_hosted_store",
  () => import("@/testing/supabase_self_hosted_store_cloud_only"),
);

vi.mock("@/supabase_admin/supabase_management_client", async () => {
  const actual = await vi.importActual<
    typeof import("@/supabase_admin/supabase_management_client")
  >("@/supabase_admin/supabase_management_client");

  return {
    ...actual,
    bulkUpdateFunctions: vi.fn(),
    deleteSupabaseFunction: vi.fn(),
    deploySupabaseFunction: vi.fn(),
    listSupabaseFunctions: vi.fn(),
    // Admission is covered by its own tests: hand the requested folder back.
    withSupabaseFunctionDeployment: vi.fn(
      async (
        target: { sourceWorkspace?: { appPath: string } },
        operation: (context: unknown, appPath: string) => Promise<unknown>,
      ) =>
        operation(
          { releaseResources: () => {} },
          target.sourceWorkspace?.appPath ?? "/apps/main-folder",
        ),
    ),
  };
});

vi.mock("@/ipc/processors/supabase_dependency_analysis", () => ({
  runSupabaseDependencyAnalysis: vi.fn(async () => ({
    kind: "partial" as const,
    functionNames: ["alpha"],
  })),
}));

async function waitForAssertion(assertion: () => void) {
  const startedAt = Date.now();
  let lastError: unknown;

  while (Date.now() - startedAt < 1000) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  throw lastError;
}

describe("deployAllSupabaseFunctions progress", () => {
  let appPath: string;

  beforeEach(async () => {
    appPath = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-supabase-"));
    for (const functionName of ["alpha", "beta"]) {
      await fs.mkdir(
        path.join(appPath, "supabase", "functions", functionName),
        {
          recursive: true,
        },
      );
      await fs.writeFile(
        path.join(appPath, "supabase", "functions", functionName, "index.ts"),
        "Deno.serve(() => new Response('ok'));",
      );
    }

    vi.mocked(deploySupabaseFunction).mockImplementation(
      async ({ functionName }) =>
        ({
          slug: functionName,
        }) as any,
    );
    vi.mocked(listSupabaseFunctions).mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it("emits finished only after bulk activation completes", async () => {
    const progressEvents: SupabaseDeployProgress[] = [];
    let finishActivation: () => void = () => {};
    vi.mocked(bulkUpdateFunctions).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishActivation = resolve;
        }),
    );

    const deployment = deployAllSupabaseFunctions({
      appPath,
      supabaseProjectId: "project-id",
      supabaseOrganizationSlug: null,
      skipPruneEdgeFunctions: true,
      onProgress: (progress) => progressEvents.push(progress),
    });

    await waitForAssertion(() => {
      expect(bulkUpdateFunctions).toHaveBeenCalledOnce();
    });

    expect(progressEvents.map((event) => event.phase)).not.toContain(
      "finished",
    );

    finishActivation();
    await expect(deployment).resolves.toEqual([]);

    expect(progressEvents.at(-1)?.phase).toBe("finished");
  });

  it("captures the entire batch before upload and keeps shared bytes stable across later edits", async () => {
    const sharedPath = path.join(appPath, "supabase/functions/_shared");
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, "common.ts"), "original shared");
    for (const name of ["gamma", "delta", "epsilon", "zeta"]) {
      await fs.mkdir(path.join(appPath, "supabase/functions", name));
      await fs.writeFile(
        path.join(appPath, "supabase/functions", name, "index.ts"),
        "original function",
      );
    }
    await deployAllSupabaseFunctions({
      appPath,
      supabaseProjectId: "project-id",
      supabaseOrganizationSlug: null,
      skipPruneEdgeFunctions: true,
      onSnapshotCaptured: async () => {
        expect(deploySupabaseFunction).not.toHaveBeenCalled();
        await fs.rm(path.join(appPath, "supabase"), { recursive: true });
      },
    });
    const captured = vi
      .mocked(deploySupabaseFunction)
      .mock.calls.map(([args]) => args.snapshot!);
    expect(captured).toHaveLength(6);
    const shared = captured[0].files.find(
      (file) => file.relativePath === "_shared/common.ts",
    )!;
    expect(await shared.content.text()).toBe("original shared");
    for (const snapshot of captured) {
      expect(
        snapshot.files.find(
          (file) => file.relativePath === "_shared/common.ts",
        ),
      ).toBe(shared);
      expect(
        snapshot.files.some(
          (file) => file.relativePath === snapshot.entrypointPath,
        ),
      ).toBe(true);
    }
  });

  it("never activates or prunes a batch cancelled after snapshot capture", async () => {
    const controller = new AbortController();
    await expect(
      deployAllSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: false,
        signal: controller.signal,
        onSnapshotCaptured: () => controller.abort(new Error("Stopped")),
      }),
    ).rejects.toThrow("Stopped");
    expect(deploySupabaseFunction).not.toHaveBeenCalled();
    expect(bulkUpdateFunctions).not.toHaveBeenCalled();
    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("emits failed instead of finished when bulk activation fails", async () => {
    const progressEvents: SupabaseDeployProgress[] = [];
    vi.mocked(bulkUpdateFunctions).mockRejectedValue(
      new Error("activation down"),
    );

    await expect(
      deployAllSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        onProgress: (progress) => progressEvents.push(progress),
      }),
    ).resolves.toEqual(["Failed to bulk update functions: activation down"]);

    expect(progressEvents.map((event) => event.phase)).not.toContain(
      "finished",
    );
    expect(progressEvents.at(-1)?.phase).toBe("failed");
  });

  it("bundles and activates only the requested subset with subset progress totals", async () => {
    const progressEvents: SupabaseDeployProgress[] = [];

    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        functionNames: ["alpha"],
        onProgress: (progress) => progressEvents.push(progress),
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(1);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "alpha",
        bundleOnly: true,
      }),
    );
    expect(bulkUpdateFunctions).toHaveBeenCalledWith(
      expect.objectContaining({
        functions: [expect.objectContaining({ slug: "alpha" })],
      }),
    );
    expect(progressEvents.every((event) => event.total === 1)).toBe(true);
    expect(progressEvents.at(-1)?.phase).toBe("finished");
  });

  it("prunes against the complete local function set during partial deploys", async () => {
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "alpha" },
      { slug: "beta" },
      { slug: "old-fn" },
    ] as any);

    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: "org",
        skipPruneEdgeFunctions: false,
        functionNames: ["alpha"],
      }),
    ).resolves.toEqual([]);

    expect(deleteSupabaseFunction).toHaveBeenCalledTimes(1);
    expect(deleteSupabaseFunction).toHaveBeenCalledWith({
      supabaseProjectId: "project-id",
      functionName: "old-fn",
      organizationSlug: "org",
    });
  });

  it("keeps functions that only an unmerged chat's worktree has when pruning from the app's folder", async () => {
    // A chat deployed send-email from its worktree, but its merge is blocked,
    // so the app's folder lacks it. Redeploying from the folder must not
    // delete it out from under the chat's preview.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dyad-worktrees-"));
    try {
      const globalConfig = path.join(root, "gitconfig");
      await fs.writeFile(globalConfig, "");
      vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      const git = (args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            ...args,
          ],
          { cwd: appPath, stdio: "pipe" },
        );
      git(["init", "-q", "-b", "main"]);
      git(["add", "-A"]);
      git(["commit", "-q", "-m", "init"]);
      const chatWorktree = path.join(root, "chat-9");
      git(["worktree", "add", "-q", "-b", "dyad/chat-9", chatWorktree]);
      const unmerged = path.join(
        chatWorktree,
        "supabase",
        "functions",
        "send-email",
      );
      await fs.mkdir(unmerged, { recursive: true });
      await fs.writeFile(path.join(unmerged, "index.ts"), "Deno.serve();");
      // A worktree on a branch of the user's own is not a chat's.
      const ownWorktree = path.join(root, "own");
      git(["worktree", "add", "-q", "-b", "experiment", ownWorktree]);
      const own = path.join(ownWorktree, "supabase", "functions", "own-fn");
      await fs.mkdir(own, { recursive: true });
      await fs.writeFile(path.join(own, "index.ts"), "Deno.serve();");
      vi.mocked(listSupabaseFunctions).mockResolvedValue([
        { slug: "alpha" },
        { slug: "send-email" },
        { slug: "own-fn" },
        { slug: "old-fn" },
      ] as any);
      let summary: { prunedFunctionNames: string[] } | null = null;

      await expect(
        deployAllSupabaseFunctions({
          appPath,
          supabaseProjectId: "project-id",
          supabaseOrganizationSlug: "org",
          skipPruneEdgeFunctions: false,
          onSummary: (nextSummary) => {
            summary = nextSummary;
          },
        }),
      ).resolves.toEqual([]);

      expect(
        vi
          .mocked(deleteSupabaseFunction)
          .mock.calls.map(([args]) => args.functionName),
      ).toEqual(["own-fn", "old-fn"]);
      expect(summary!.prunedFunctionNames).toEqual(["own-fn", "old-fn"]);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs pruning without bundling when the requested subset is empty", async () => {
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "alpha" },
      { slug: "old-fn" },
    ] as any);

    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: "org",
        skipPruneEdgeFunctions: false,
        functionNames: [],
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).not.toHaveBeenCalled();
    expect(bulkUpdateFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).toHaveBeenCalledWith({
      supabaseProjectId: "project-id",
      functionName: "old-fn",
      organizationSlug: "org",
    });
  });

  it("does not prune remote functions when a manual sync has no valid local functions", async () => {
    let summary: {
      functionCount: number;
      prunedFunctionNames: string[];
    } | null = null;
    await fs.rm(path.join(appPath, "supabase", "functions", "alpha"), {
      recursive: true,
    });
    await fs.rm(path.join(appPath, "supabase", "functions", "beta"), {
      recursive: true,
    });
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "old-fn" },
    ] as any);

    await expect(
      deployAllSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: "org",
        skipPruneEdgeFunctions: false,
        onSummary: (nextSummary) => {
          summary = nextSummary;
        },
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).not.toHaveBeenCalled();
    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
    expect(summary).toEqual({
      functionCount: 0,
      prunedFunctionNames: [],
    });
  });

  it("does not prune remote functions when the functions directory is missing", async () => {
    await fs.rm(path.join(appPath, "supabase", "functions"), {
      recursive: true,
    });
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "old-fn" },
    ] as any);

    await expect(
      deployAllSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: false,
      }),
    ).resolves.toEqual([]);

    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("keeps remote functions when empty manual sync pruning is disabled", async () => {
    await fs.rm(path.join(appPath, "supabase", "functions"), {
      recursive: true,
    });
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "old-fn" },
    ] as any);

    await expect(
      deployAllSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
      }),
    ).resolves.toEqual([]);

    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("returns an error when a non-empty requested subset has no valid local functions", async () => {
    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: false,
        functionNames: ["missing"],
      }),
    ).resolves.toEqual([
      "Requested Supabase functions do not exist locally or are missing index.ts: missing",
    ]);

    expect(deploySupabaseFunction).not.toHaveBeenCalled();
    expect(listSupabaseFunctions).not.toHaveBeenCalled();
  });

  it("returns an error for missing requested functions while deploying valid requested functions", async () => {
    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        functionNames: ["alpha", "missing"],
      }),
    ).resolves.toEqual([
      "Requested Supabase functions do not exist locally or are missing index.ts: missing",
    ]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(1);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "alpha",
        bundleOnly: true,
      }),
    );
    expect(bulkUpdateFunctions).toHaveBeenCalledWith(
      expect.objectContaining({
        functions: [expect.objectContaining({ slug: "alpha" })],
      }),
    );
  });

  it("does not prune during partial deploys when pruning is skipped", async () => {
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "old-fn" },
    ] as any);

    await expect(
      deploySupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        functionNames: ["alpha"],
      }),
    ).resolves.toEqual([]);

    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("deploys pending functions when no shared modules changed", async () => {
    await expect(
      deployAffectedSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        sharedModulesChanged: false,
        changedSharedModulePaths: [],
        pendingFunctionDeploys: ["beta", "beta"],
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(1);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "beta",
        bundleOnly: true,
      }),
    );
  });

  it("deploys a worktree's own folder and never prunes from it", async () => {
    vi.mocked(listSupabaseFunctions).mockResolvedValue([
      { slug: "from-main-folder" } as any,
    ]);

    await expect(
      deployAffectedSupabaseFunctions({
        appId: 4,
        workspaceKey: 1_000_000_004,
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: false,
        // Falls back to every function the worktree has.
        sharedModulesChanged: true,
        changedSharedModulePaths: [],
        pendingFunctionDeploys: [],
      }),
    ).resolves.toEqual([]);

    expect(withSupabaseFunctionDeployment).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 4,
        sourceWorkspace: { coordinationKey: 1_000_000_004, appPath },
      }),
      expect.any(Function),
    );
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "alpha", appPath }),
    );
    // The app's folder and other chats' worktrees may need what it lacks.
    expect(listSupabaseFunctions).not.toHaveBeenCalled();
    expect(deleteSupabaseFunction).not.toHaveBeenCalled();
  });

  it("falls back to all functions when shared paths are missing", async () => {
    await expect(
      deployAffectedSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        sharedModulesChanged: true,
        changedSharedModulePaths: [],
        pendingFunctionDeploys: ["beta"],
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(2);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "alpha" }),
    );
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "beta" }),
    );
  });

  it("falls back to all functions when dependency analysis fails", async () => {
    vi.mocked(runSupabaseDependencyAnalysis).mockRejectedValueOnce(
      new Error("worker crashed"),
    );

    await expect(
      deployAffectedSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        sharedModulesChanged: true,
        changedSharedModulePaths: ["supabase/functions/_shared/foo.ts"],
        pendingFunctionDeploys: [],
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(2);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "alpha" }),
    );
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "beta" }),
    );
  });

  it("deploys the union of shared-affected functions and pending functions", async () => {
    await fs.mkdir(path.join(appPath, "supabase", "functions", "_shared"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(appPath, "supabase", "functions", "_shared", "foo.ts"),
      "export const foo = 1;",
    );
    await fs.writeFile(
      path.join(appPath, "supabase", "functions", "alpha", "index.ts"),
      "import '../_shared/foo.ts';",
    );

    await expect(
      deployAffectedSupabaseFunctions({
        appPath,
        supabaseProjectId: "project-id",
        supabaseOrganizationSlug: null,
        skipPruneEdgeFunctions: true,
        sharedModulesChanged: true,
        changedSharedModulePaths: ["supabase/functions/_shared/foo.ts"],
        pendingFunctionDeploys: ["beta"],
      }),
    ).resolves.toEqual([]);

    expect(deploySupabaseFunction).toHaveBeenCalledTimes(2);
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "alpha" }),
    );
    expect(deploySupabaseFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "beta" }),
    );
  });
});
