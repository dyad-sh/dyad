// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileSupabaseFunctions } from "./supabase_function_reconcile";
import { SupabaseFunctionSyncDeferredError } from "./supabase_recording_deferred_sync";

const mocks = vi.hoisted(() => ({
  exists: vi.fn(),
  deployAffected: vi.fn(),
  deleteFunction: vi.fn(),
  withDeployment: vi.fn(),
  releaseResources: vi.fn(),
}));

vi.mock("./supabase_utils", () => ({
  supabaseFunctionEntryExists: mocks.exists,
  deployAffectedSupabaseFunctions: mocks.deployAffected,
}));
vi.mock("./supabase_management_client", () => ({
  deleteSupabaseFunction: mocks.deleteFunction,
  withSupabaseFunctionDeployment: mocks.withDeployment,
}));

const target = {
  appId: 3,
  supabaseProjectId: "project-id",
  organizationSlug: "org",
  skipPruneEdgeFunctions: false,
  pruneDanglingFunctions: false,
  functionNames: ["alpha", "gone"],
  sharedModulesChanged: false,
  sharedModulePaths: [],
};

describe("reconcileSupabaseFunctions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exists.mockImplementation(
      async (_appPath: string, name: string) => name !== "gone",
    );
    mocks.deployAffected.mockImplementation(
      async (args: { onSnapshotCaptured?: () => Promise<void> }) => {
        await args.onSnapshotCaptured?.();
        return [];
      },
    );
    mocks.deleteFunction.mockResolvedValue(undefined);
    // The app's folder as deployment admission resolves it.
    mocks.withDeployment.mockImplementation(
      async (
        _target: unknown,
        operation: (context: unknown, appPath: string) => Promise<unknown>,
      ) =>
        operation({ releaseResources: mocks.releaseResources }, "/apps/demo"),
    );
  });

  it("deploys what the app's folder has and deletes what it lacks", async () => {
    expect(await reconcileSupabaseFunctions(target)).toEqual([]);

    expect(mocks.exists).toHaveBeenCalledWith("/apps/demo", "alpha");
    expect(mocks.deleteFunction).toHaveBeenCalledWith({
      supabaseProjectId: "project-id",
      functionName: "gone",
      organizationSlug: "org",
    });
    expect(mocks.deployAffected).toHaveBeenCalledWith(
      expect.objectContaining({
        appPath: "/apps/demo",
        pendingFunctionDeploys: ["alpha"],
        // Other chats may have deployed functions the folder lacks yet.
        skipPruneEdgeFunctions: true,
      }),
    );
    // The nested calls run under this admission instead of their own.
    expect(mocks.deployAffected.mock.calls[0][0]).not.toHaveProperty("appId");
    expect(mocks.deleteFunction.mock.calls[0][0]).not.toHaveProperty("appId");
  });

  it("checks the folder and deploys under one deployment admission", async () => {
    await reconcileSupabaseFunctions(target);

    expect(mocks.withDeployment).toHaveBeenCalledTimes(1);
    expect(mocks.withDeployment).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 3,
        supabaseProjectId: "project-id",
        sync: {
          organizationSlug: "org",
          functionNames: ["alpha", "gone"],
          sharedModulesChanged: false,
          sharedModulePaths: [],
          pruneDanglingFunctions: false,
        },
      }),
      expect.any(Function),
    );
    // Deletes start after the snapshot, with the folder's claims released.
    expect(mocks.releaseResources).toHaveBeenCalledWith([
      "repository",
      "provider",
    ]);
    expect(mocks.releaseResources.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteFunction.mock.invocationCallOrder[0],
    );
  });

  it("propagates a deferral instead of reporting a finished sync", async () => {
    mocks.withDeployment.mockRejectedValue(
      new SupabaseFunctionSyncDeferredError(),
    );

    await expect(
      reconcileSupabaseFunctions({ ...target, functionNames: ["gone"] }),
    ).rejects.toBeInstanceOf(SupabaseFunctionSyncDeferredError);
    expect(mocks.deleteFunction).not.toHaveBeenCalled();
  });

  it("prunes like any app deploy when asked to", async () => {
    await reconcileSupabaseFunctions({
      ...target,
      pruneDanglingFunctions: true,
    });
    expect(mocks.deployAffected).toHaveBeenCalledWith(
      expect.objectContaining({ skipPruneEdgeFunctions: false }),
    );
  });

  it("keeps functions the folder lacks when the user keeps extra functions", async () => {
    await reconcileSupabaseFunctions({
      ...target,
      skipPruneEdgeFunctions: true,
      pruneDanglingFunctions: true,
    });
    expect(mocks.deleteFunction).not.toHaveBeenCalled();
    expect(mocks.deployAffected).toHaveBeenCalledWith(
      expect.objectContaining({ skipPruneEdgeFunctions: true }),
    );
  });

  it("redeploys functions a changed shared module affects", async () => {
    await reconcileSupabaseFunctions({
      ...target,
      functionNames: [],
      sharedModulesChanged: true,
      sharedModulePaths: ["supabase/functions/_shared/cors.ts"],
    });
    expect(mocks.deployAffected).toHaveBeenCalledWith(
      expect.objectContaining({
        sharedModulesChanged: true,
        changedSharedModulePaths: ["supabase/functions/_shared/cors.ts"],
        pendingFunctionDeploys: [],
      }),
    );
  });

  it("reports failed deletes, but not missing functions", async () => {
    mocks.exists.mockResolvedValue(false);
    mocks.deleteFunction.mockImplementation(
      async ({ functionName }: { functionName: string }) => {
        if (functionName === "missing") {
          throw Object.assign(new Error("not found"), {
            response: new Response(null, { status: 404 }),
          });
        }
        throw new Error("boom");
      },
    );

    const errors = await reconcileSupabaseFunctions({
      ...target,
      functionNames: ["missing", "broken"],
    });

    expect(errors).toEqual(["delete broken: Error: boom"]);
    expect(mocks.deployAffected).not.toHaveBeenCalled();
  });

  it("keeps delete failures when the deploy throws", async () => {
    mocks.deleteFunction.mockRejectedValue(new Error("boom"));
    mocks.deployAffected.mockImplementation(
      async (args: { onSnapshotCaptured?: () => Promise<void> }) => {
        await args.onSnapshotCaptured?.();
        throw new Error("upload failed");
      },
    );

    const errors = await reconcileSupabaseFunctions(target);

    expect(errors).toEqual([
      "delete gone: Error: boom",
      "deploy: Error: upload failed",
    ]);
  });

  it("still deletes when capture fails before the snapshot", async () => {
    mocks.deployAffected.mockRejectedValue(new Error("no inventory"));

    const errors = await reconcileSupabaseFunctions(target);

    expect(mocks.deleteFunction).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "gone" }),
    );
    expect(errors).toEqual(["deploy: Error: no inventory"]);
  });
});
