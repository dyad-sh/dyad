// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DyadErrorKind } from "@/errors/dyad_error";
import { activeRecordings } from "@/ipc/services/recording_registry";
import { appOperationCoordinator } from "@/ipc/services/app_operation_coordinator";
import { withSupabaseFunctionDeployment } from "./supabase_management_client";
import {
  isSupabaseFunctionSyncDeferred,
  resetDeferredSupabaseFunctionSyncForTests,
} from "./supabase_recording_deferred_sync";

vi.mock(
  "@/supabase_admin/supabase_self_hosted_store",
  () => import("@/testing/supabase_self_hosted_store_cloud_only"),
);

const mocks = vi.hoisted(() => ({
  findApp: vi.fn(),
  reconcile: vi.fn(),
  deployAll: vi.fn(),
  fetch: vi.fn(),
  sendToWindow: vi.fn(),
}));

vi.mock("@/window_infrastructure/main/window_registry", () => ({
  windowRegistry: {
    routePresentation: () => "window-1",
    endpointForSession: () => ({ send: mocks.sendToWindow }),
  },
}));

vi.mock("@/paths/paths", () => ({ getDyadAppPath: (value: string) => value }));
vi.mock("@/db", () => ({
  db: { query: { apps: { findFirst: mocks.findApp } } },
}));
vi.mock("@/main/settings", () => ({
  readSettings: () => ({
    skipPruneEdgeFunctions: false,
    supabase: {
      accessToken: { value: "test-token" },
      expiresIn: 60 * 60,
      tokenTimestamp: Math.floor(Date.now() / 1000),
    },
  }),
  writeSettings: vi.fn(),
}));
vi.mock("./supabase_utils", () => ({
  deployAllSupabaseFunctions: mocks.deployAll,
}));
// What reconciling a function set does is covered by its own test.
vi.mock("./supabase_function_reconcile", () => ({
  reconcileSupabaseFunctions: mocks.reconcile,
}));

function startRecording(appId: number) {
  let end!: () => void;
  const done = new Promise<{ envRestored: boolean }>((resolve) => {
    end = () => {
      activeRecordings.delete(appId);
      resolve({ envRestored: true });
    };
  });
  activeRecordings.set(appId, { appId, stop: () => {}, done });
  return end;
}

const sync = {
  organizationSlug: null,
  functionNames: ["alpha", "gone"],
  sharedModulesChanged: true,
  sharedModulePaths: ["supabase/functions/_shared/cors.ts"],
};

describe("Supabase function sync during a recording", () => {
  beforeEach(() => {
    mocks.findApp.mockResolvedValue({
      supabaseProjectId: "project-id",
      path: "/apps/demo",
    });
    mocks.reconcile.mockResolvedValue([]);
    mocks.deployAll.mockResolvedValue([]);
    mocks.fetch.mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    activeRecordings.clear();
    resetDeferredSupabaseFunctionSyncForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("defers instead of queueing behind the recording, then reconciles after it ends", async () => {
    const endRecording = startRecording(5);
    const operation = vi.fn();

    const error = await withSupabaseFunctionDeployment(
      { appId: 5, supabaseProjectId: "project-id", sync },
      operation,
    ).catch((caught: unknown) => caught);

    expect(isSupabaseFunctionSyncDeferred(error)).toBe(true);
    expect(operation).not.toHaveBeenCalled();
    expect(appOperationCoordinator.isBusy(5, ["supabase-functions"])).toBe(
      false,
    );
    expect(mocks.reconcile).not.toHaveBeenCalled();

    endRecording();

    // Deploy what the app's folder has, delete the rest (per the setting),
    // and prune like any app deploy.
    await vi.waitFor(() =>
      expect(mocks.reconcile).toHaveBeenCalledWith({
        appId: 5,
        supabaseProjectId: "project-id",
        organizationSlug: null,
        skipPruneEdgeFunctions: false,
        pruneDanglingFunctions: true,
        functionNames: ["alpha", "gone"],
        sharedModulesChanged: true,
        sharedModulePaths: ["supabase/functions/_shared/cors.ts"],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.sendToWindow).not.toHaveBeenCalled();
  });

  it("keeps a deferred worktree resync from pruning other chats' functions", async () => {
    const endRecording = startRecording(11);

    // A worktree resync asks not to prune; an ordinary deploy defers too.
    for (const deferred of [
      { ...sync, pruneDanglingFunctions: false },
      { organizationSlug: null, functionNames: ["beta"] },
    ]) {
      await expect(
        withSupabaseFunctionDeployment(
          { appId: 11, supabaseProjectId: "project-id", sync: deferred },
          vi.fn(),
        ),
      ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    }
    endRecording();

    await vi.waitFor(() =>
      expect(mocks.reconcile).toHaveBeenCalledWith(
        expect.objectContaining({
          functionNames: ["alpha", "gone", "beta"],
          pruneDanglingFunctions: false,
        }),
      ),
    );
  });

  it("does not prune on a deferred whole-set deploy when a resync asked not to", async () => {
    const endRecording = startRecording(12);

    for (const deferred of [
      { organizationSlug: null },
      { ...sync, pruneDanglingFunctions: false },
    ]) {
      await expect(
        withSupabaseFunctionDeployment(
          { appId: 12, supabaseProjectId: "project-id", sync: deferred },
          vi.fn(),
        ),
      ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    }
    endRecording();

    await vi.waitFor(() =>
      expect(mocks.deployAll).toHaveBeenCalledWith(
        expect.objectContaining({ appId: 12, skipPruneEdgeFunctions: true }),
      ),
    );
  });

  it("refuses a worktree deploy during a recording instead of deferring it", async () => {
    const endRecording = startRecording(13);
    const operation = vi.fn();

    // The deferred sync would reconcile from the app's folder, which does not
    // have the chat's version of the function yet.
    const error = await withSupabaseFunctionDeployment(
      {
        appId: 13,
        supabaseProjectId: "project-id",
        sync,
        sourceWorkspace: {
          coordinationKey: 1_000_000_013,
          appPath: "/worktrees/chat-1",
        },
      },
      operation,
    ).catch((caught: unknown) => caught);

    expect(isSupabaseFunctionSyncDeferred(error)).toBe(false);
    expect(error).toMatchObject({
      kind: DyadErrorKind.Precondition,
      message: expect.stringContaining("Stop the recording session"),
    });
    expect(operation).not.toHaveBeenCalled();
    endRecording();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("shows an error toast when the deferred deploy reports errors", async () => {
    const endRecording = startRecording(9);
    mocks.reconcile.mockResolvedValue(["alpha: bundle failed"]);

    await expect(
      withSupabaseFunctionDeployment(
        { appId: 9, supabaseProjectId: "project-id", sync },
        vi.fn(),
      ),
    ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    endRecording();

    await vi.waitFor(() =>
      expect(mocks.sendToWindow).toHaveBeenCalledWith("toast:error", {
        message: expect.stringContaining("alpha: bundle failed"),
        persist: true,
        toastId: "supabase-deferred-sync-9",
      }),
    );
  });

  it("shows an error toast when the deferred deploy throws", async () => {
    const endRecording = startRecording(10);
    mocks.deployAll.mockRejectedValue(new Error("network down"));

    await expect(
      withSupabaseFunctionDeployment(
        {
          appId: 10,
          supabaseProjectId: "project-id",
          sync: { organizationSlug: null },
        },
        vi.fn(),
      ),
    ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    endRecording();

    await vi.waitFor(() =>
      expect(mocks.sendToWindow).toHaveBeenCalledWith(
        "toast:error",
        expect.objectContaining({
          message: expect.stringContaining("network down"),
        }),
      ),
    );
  });

  it("redeploys every function when a whole-set deploy was deferred", async () => {
    const endRecording = startRecording(6);

    await expect(
      withSupabaseFunctionDeployment(
        {
          appId: 6,
          supabaseProjectId: "project-id",
          sync: { organizationSlug: null },
        },
        vi.fn(),
      ),
    ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    endRecording();

    await vi.waitFor(() =>
      expect(mocks.deployAll).toHaveBeenCalledWith(
        expect.objectContaining({ appId: 6, supabaseProjectId: "project-id" }),
      ),
    );
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("drops deferred work when the app's project changed during the recording", async () => {
    const endRecording = startRecording(7);
    mocks.findApp.mockResolvedValue({
      supabaseProjectId: "other-project",
      path: "/apps/demo",
    });

    await expect(
      withSupabaseFunctionDeployment(
        { appId: 7, supabaseProjectId: "project-id", sync },
        vi.fn(),
      ),
    ).rejects.toSatisfy(isSupabaseFunctionSyncDeferred);
    endRecording();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.sendToWindow).not.toHaveBeenCalled();
  });
});

describe("withSupabaseFunctionDeployment from a chat worktree", () => {
  beforeEach(() => {
    mocks.findApp.mockResolvedValue({
      supabaseProjectId: "project-id",
      path: "/apps/demo",
    });
  });

  it("deploys the worktree's folder, claimed on the worktree's key", async () => {
    const workspaceKey = 1_000_000_021;
    let seen: { appPath: string; workspaceBusy: boolean; appBusy: boolean };

    await withSupabaseFunctionDeployment(
      {
        appId: 21,
        supabaseProjectId: "project-id",
        sync: { organizationSlug: null, functionNames: ["alpha"] },
        sourceWorkspace: {
          coordinationKey: workspaceKey,
          appPath: "/worktrees/chat-1",
        },
      },
      async (_context, appPath) => {
        seen = {
          appPath,
          // A writer of the worktree's files waits for the capture.
          workspaceBusy: appOperationCoordinator.isBusy(workspaceKey, [
            "repository-worktree",
          ]),
          // Project ownership stays on the app.
          appBusy: appOperationCoordinator.isBusy(21, ["supabase-functions"]),
        };
      },
    );

    expect(seen!).toEqual({
      appPath: "/worktrees/chat-1",
      workspaceBusy: true,
      appBusy: true,
    });
  });
});

describe("withSupabaseFunctionDeployment cancellation", () => {
  beforeEach(() => {
    mocks.findApp.mockResolvedValue({
      supabaseProjectId: "project-id",
      path: "/apps/demo",
    });
  });

  it("reports a cancelled deployment as a user cancellation", async () => {
    const abortController = new AbortController();

    const error = await withSupabaseFunctionDeployment(
      {
        appId: 8,
        supabaseProjectId: "project-id",
        signal: abortController.signal,
        sync: { organizationSlug: null, functionNames: ["alpha"] },
      },
      async () => {
        abortController.abort();
        abortController.signal.throwIfAborted();
      },
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ kind: DyadErrorKind.UserCancelled });
  });
});
