import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { deleteFileTool } from "./delete_file";
import type { AgentContext } from "./types";
import { gitRemove } from "@/ipc/utils/git_utils";
import {
  deleteSupabaseFunction,
  deploySupabaseFunction,
} from "../../../../../../supabase_admin/supabase_management_client";
import { resolveSelfAlias } from "@/ipc/utils/path_test_utils";
import { getFileWriteKey, withLock } from "@/ipc/utils/lock_utils";
import { SupabaseFunctionSyncDeferredError } from "@/supabase_admin/supabase_recording_deferred_sync";
import { SupabaseFunctionsUnsupportedError } from "@/supabase_admin/supabase_function_sync_skip";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    default: {
      existsSync: vi.fn(),
      realpathSync: vi.fn((filePath: string) => filePath),
      lstatSync: vi.fn(),
      rmdirSync: vi.fn(),
      unlinkSync: vi.fn(),
      promises: {
        realpath: vi.fn(async (filePath: string) => filePath),
        lstat: vi.fn(),
      },
    },
  };
});

vi.mock("node:fs/promises", async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  return {
    ...actual,
    default: {
      ...actual,
      access: vi.fn(),
    },
  };
});

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

vi.mock("@/ipc/utils/git_utils", () => ({
  gitRemove: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../../../../supabase_admin/supabase_management_client", () => ({
  deleteSupabaseFunction: vi.fn().mockResolvedValue(undefined),
  deploySupabaseFunction: vi.fn().mockResolvedValue(undefined),
}));

describe("deleteFileTool", () => {
  const mockContext: AgentContext = {
    event: {} as any,
    appId: 1,
    appPath: "/test/app",
    referencedApps: new Map(),
    chatId: 1,
    supabaseProjectId: null,
    supabaseOrganizationSlug: null,
    neonProjectId: null,
    neonActiveBranchId: null,
    frameworkType: null,
    messageId: 1,
    isSharedModulesChanged: false,
    sharedServerModulePaths: [],
    pendingFunctionDeploys: [],
    isDyadPro: false,
    todos: [],
    dyadRequestId: "test-request",
    fileEditTracker: {},
    testingEnabled: true,
    testRunAttempts: new Map(),
    onXmlStream: vi.fn(),
    onXmlComplete: vi.fn(),
    requireConsent: vi.fn().mockResolvedValue(true),
    appendUserMessage: vi.fn(),
    onUpdateTodos: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fs.realpathSync).mockImplementation((filePath) =>
      String(filePath),
    );
    vi.mocked(fs.promises.realpath).mockImplementation(async (filePath) =>
      String(filePath),
    );
    vi.mocked(fsPromises.access).mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );
  });

  describe("schema validation", () => {
    it("rejects empty path", () => {
      const schema = deleteFileTool.inputSchema;
      expect(() => schema.parse({ path: "" })).toThrow("Path cannot be empty");
    });

    it("rejects whitespace-only path", () => {
      const schema = deleteFileTool.inputSchema;
      expect(() => schema.parse({ path: "   " })).toThrow(
        "Path cannot be empty",
      );
    });
  });

  describe("execute safety checks", () => {
    it("treats the Implementer's assigned paths as advisory", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const context = {
        ...mockContext,
        subagentPersona: "implementer" as const,
        subagentPathScope: ["src/auth"],
      };

      await expect(
        deleteFileTool.execute({ path: "src/admin.ts" }, context),
      ).resolves.toContain("Successfully deleted");

      expect(fs.unlinkSync).toHaveBeenCalledWith(
        path.join(mockContext.appPath, "src/admin.ts"),
      );
      expect(fs.rmdirSync).not.toHaveBeenCalled();
    });

    it.each([".", "./", ".\\", "foo/..", "foo\\.."])(
      "rejects project-root-equivalent path: %s",
      async (path) => {
        await expect(
          deleteFileTool.execute({ path }, mockContext),
        ).rejects.toThrow(/Refusing to delete project root/);

        expect(fs.existsSync).not.toHaveBeenCalled();
        expect(fs.unlinkSync).not.toHaveBeenCalled();
        expect(fs.rmdirSync).not.toHaveBeenCalled();
        expect(gitRemove).not.toHaveBeenCalled();
      },
    );
  });

  describe("execute delete behavior", () => {
    it("deletes files with unlink and removes from git", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);

      const result = await deleteFileTool.execute(
        { path: "src/file.ts" },
        mockContext,
      );

      expect(fs.unlinkSync).toHaveBeenCalledWith(
        path.join(mockContext.appPath, "src/file.ts"),
      );
      expect(fs.rmdirSync).not.toHaveBeenCalled();
      expect(gitRemove).toHaveBeenCalledWith({
        path: "/test/app",
        filepath: "src/file.ts",
      });
      expect(result).toBe("Successfully deleted src/file.ts");
    });

    it("deletes directories with rmdir recursive", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => true,
        isSymbolicLink: () => false,
      } as any);

      const result = await deleteFileTool.execute(
        { path: "src/dir" },
        mockContext,
      );

      expect(fs.rmdirSync).toHaveBeenCalledWith(
        path.join(mockContext.appPath, "src/dir"),
        {
          recursive: true,
        },
      );
      expect(fs.unlinkSync).not.toHaveBeenCalled();
      expect(result).toBe("Successfully deleted src/dir");
    });

    it("uses the normalized path for shared Supabase modules", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const context = {
        ...mockContext,
        isSharedModulesChanged: false,
        sharedServerModulePaths: [],
      };

      await deleteFileTool.execute(
        { path: "supabase\\functions\\_shared\\util.ts" },
        context,
      );

      expect(context.isSharedModulesChanged).toBe(true);
      expect(context.sharedServerModulePaths).toEqual([
        "supabase/functions/_shared/util.ts",
      ]);
    });

    it("uses the canonical path for deployed Supabase functions", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(fs.realpathSync).mockImplementation((filePath) =>
        resolveSelfAlias(mockContext.appPath, filePath),
      );
      vi.mocked(fs.promises.realpath).mockImplementation(async (filePath) =>
        resolveSelfAlias(mockContext.appPath, filePath),
      );
      const context = {
        ...mockContext,
        supabaseProjectId: "project-id",
      };

      await deleteFileTool.execute(
        { path: "self/supabase/functions/hello-world/index.ts" },
        context,
      );

      expect(fs.unlinkSync).toHaveBeenCalledWith(
        path.join(
          mockContext.appPath,
          "supabase/functions/hello-world/index.ts",
        ),
      );
      expect(gitRemove).toHaveBeenCalledWith({
        path: "/test/app",
        filepath: "supabase/functions/hello-world/index.ts",
      });
      expect(deleteSupabaseFunction).toHaveBeenCalledWith({
        appId: 1,
        supabaseProjectId: "project-id",
        functionName: "hello-world",
        appPath: "/test/app",
        organizationSlug: null,
      });
    });

    it("deletes an isolated worktree's function under the worktree's key", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);

      await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/index.ts" },
        {
          ...mockContext,
          supabaseProjectId: "project-id",
          workspaceCoordinationKey: 1_000_000_007,
        },
      );

      // The key makes a recording refuse the deletion instead of deferring
      // it to a sync that would redeploy the app folder's copy.
      expect(deleteSupabaseFunction).toHaveBeenCalledWith(
        expect.objectContaining({
          appPath: "/test/app",
          workspaceKey: 1_000_000_007,
        }),
      );
    });

    it("defers an Implementer's remote function deletion to the root", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const onDeferredFunctionDelete = vi.fn();
      const context = {
        ...mockContext,
        supabaseProjectId: "project-id",
        subagentPersona: "implementer" as const,
        subagentPathScope: ["supabase/functions/hello-world"],
        allowDeploySideEffects: false,
        onDeferredFunctionDelete,
      };

      await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/index.ts" },
        context,
      );

      expect(onDeferredFunctionDelete).toHaveBeenCalledWith("hello-world");
      expect(deleteSupabaseFunction).not.toHaveBeenCalled();
    });

    it("queues nested function files under the top-level function name", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const onDeferredFunctionDelete = vi.fn();

      await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/lib/util.ts" },
        {
          ...mockContext,
          supabaseProjectId: "project-id",
          allowDeploySideEffects: false,
          onDeferredFunctionDelete,
        },
      );

      expect(onDeferredFunctionDelete).toHaveBeenCalledWith("hello-world");
      expect(deleteSupabaseFunction).not.toHaveBeenCalled();
    });

    it("redeploys a root function after deleting one of its nested files", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(fsPromises.access).mockResolvedValueOnce(undefined);
      const context = {
        ...mockContext,
        supabaseProjectId: "project-id",
      };

      await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/lib/util.ts" },
        context,
      );

      expect(deploySupabaseFunction).toHaveBeenCalledWith({
        appId: 1,
        supabaseProjectId: "project-id",
        functionName: "hello-world",
        appPath: "/test/app",
        organizationSlug: null,
      });
      expect(deleteSupabaseFunction).not.toHaveBeenCalled();
    });

    it("releases the file lock before waiting for function deployment admission", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const fullPath = path.join(
        mockContext.appPath,
        "supabase/functions/hello-world/index.ts",
      );
      let lockFreeDuringDeploy = false;
      vi.mocked(deleteSupabaseFunction).mockImplementationOnce(async () => {
        // A deadlock here would mean the tool still holds the file lock.
        lockFreeDuringDeploy = await Promise.race([
          withLock(await getFileWriteKey(fullPath), async () => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 50),
          ),
        ]);
      });

      await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/index.ts" },
        { ...mockContext, supabaseProjectId: "project-id" },
      );

      expect(lockFreeDuringDeploy).toBe(true);
    });

    it("reports a remote deletion deferred by an active recording as a success", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(deleteSupabaseFunction).mockRejectedValueOnce(
        new SupabaseFunctionSyncDeferredError(),
      );

      const result = await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/index.ts" },
        { ...mockContext, supabaseProjectId: "project-id" },
      );

      expect(result).toMatch(
        /^Successfully deleted .*after the recording ends/,
      );
    });

    it("reports a function on a self-hosted instance without SSH as saved but not deployed", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(deleteSupabaseFunction).mockRejectedValueOnce(
        new SupabaseFunctionsUnsupportedError(),
      );

      const result = await deleteFileTool.execute(
        { path: "supabase/functions/hello-world/index.ts" },
        { ...mockContext, supabaseProjectId: "instance-id" },
      );

      expect(result).toMatch(
        /^Successfully deleted .*added without SSH access/,
      );
    });

    it("propagates shared-module deletion to the root turn", async () => {
      vi.mocked(fs.lstatSync).mockReturnValue({
        isDirectory: () => false,
        isSymbolicLink: () => false,
      } as any);
      const onSharedServerModuleChange = vi.fn();

      await deleteFileTool.execute(
        { path: "supabase/functions/_shared/auth.ts" },
        { ...mockContext, onSharedServerModuleChange },
      );

      expect(onSharedServerModuleChange).toHaveBeenCalledWith(
        "supabase/functions/_shared/auth.ts",
      );
    });
  });

  describe("buildXml", () => {
    it("returns undefined for blank path", () => {
      const result = deleteFileTool.buildXml?.({ path: "   " }, false);
      expect(result).toBeUndefined();
    });
  });
});
