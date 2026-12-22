import fs from "node:fs";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { chats } from "@/db/schema";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { getDyadAppPath } from "@/paths/paths";
import { getCurrentCommitHash, gitCurrentBranch } from "@/ipc/utils/git_utils";
import { getFilesRecursively } from "@/ipc/utils/file_utils";
import { readAppFileForEditor } from "@/ipc/utils/bounded_text_file";
import { safeJoin } from "@/ipc/utils/path_utils";
import { normalizePath } from "../../../shared/normalizePath";
import { acquireWorkspace } from "@/ipc/services/workspace_acquisition";
import { chatWorkspaceRegistry } from "@/ipc/services/chat_workspace_registry";
import {
  chatWorkspaceService,
  getWorkspacePackageManager,
  isWorktreeIsolationEnabled,
} from "@/ipc/services/chat_workspace_service";
import {
  getActiveWorkspaceForChat,
  getWorkspaceForChat,
  getWorkspaceAppPath,
  getWorkspaceById,
  getOriginalAppPath,
  isWorkspaceIntegrated,
  listWorkspacesForApp,
  readIntegrationState,
  type ChatWorkspaceRow,
} from "@/ipc/services/chat_workspace_store";
import { hasOnlyInstallWrittenChanges } from "@/ipc/services/workspace_integration_queue";
import {
  getUnavailableWorkspaceUndoReason,
  getWorkspaceTurnsToUndo,
  undoIsolatedChatTurns,
} from "@/ipc/services/workspace_turn_undo";
import { selectIntegrationCapabilities } from "@/workspace_integration/state";
import {
  workspaceRuntimeId,
  workspaceIdFromRuntimeId,
} from "../../../shared/workspace_runtime_id";
import { workspaceContracts } from "../types/workspace";
import { createTypedHandler } from "./base";

/**
 * Errs toward "yes", so the delete dialogs warn when Git can't tell. A
 * lockfile a preview install rewrote is not the chat's work.
 */
async function hasUnmergedWork(workspace: ChatWorkspaceRow): Promise<boolean> {
  try {
    if (workspace.status === "dormant") {
      // No checkout to inspect, but Git outside Dyad can still move (or
      // delete) the branch it kept.
      const original = await getOriginalAppPath(workspace.appId);
      return (
        !original ||
        (await getCurrentCommitHash({
          path: original,
          ref: `refs/heads/${workspace.branch}`,
        })) !== workspace.lastIntegratedCommit
      );
    }
    if (!(await isWorkspaceIntegrated(workspace))) return true;
    return !(await hasOnlyInstallWrittenChanges(workspace.path));
  } catch {
    return true;
  }
}

/** The folder a chat's preview serves: its worktree, or the app's own. */
async function resolvePreviewFolder(chatId: number): Promise<string> {
  const appPath = await chatWorkspaceService.resolveChatAppPath(chatId);
  if (!appPath) {
    throw new DyadError("Chat not found", DyadErrorKind.NotFound);
  }
  return appPath;
}

export function registerWorkspaceHandlers() {
  // Only explicit preview actions use this endpoint. Automatic starts on
  // chat selection must neither restore a checkout nor change its deadline.
  createTypedHandler(
    workspaceContracts.preparePreview,
    async (_, { runtimeAppId }) => {
      const id = workspaceIdFromRuntimeId(runtimeAppId);
      if (id === null)
        throw new DyadError(
          "Invalid workspace preview",
          DyadErrorKind.Validation,
        );
      const workspace = getWorkspaceById(id);
      if (!workspace) {
        throw new DyadError(
          "Workspace preview is unavailable",
          DyadErrorKind.Precondition,
        );
      }
      // Preparation ends at the IPC boundary. The subsequent start checks
      // this same runtime id again under its runtime claim.
      const lease = await acquireWorkspace(workspace, "read");
      lease.release();
    },
  );

  createTypedHandler(
    workspaceContracts.getChatWorkspaceStatus,
    async (_, { chatId }) => {
      const chat = await db.query.chats.findFirst({
        columns: { id: true, appId: true },
        where: eq(chats.id, chatId),
        with: { app: { columns: { path: true } } },
      });
      if (!chat) {
        throw new DyadError("Chat not found", DyadErrorKind.NotFound);
      }
      const writableTurnRunning = chatWorkspaceRegistry
        .getWritableChatIds(chat.appId)
        .includes(chatId);
      const workspace = getWorkspaceForChat(chatId);
      const unavailable = workspace?.status === "unavailable";
      const dormant = workspace?.status === "dormant";
      if (
        workspace &&
        (dormant ||
          unavailable ||
          (workspace.status === "active" &&
            fs.existsSync(getWorkspaceAppPath(workspace))))
      ) {
        const state = readIntegrationState(workspace);
        return {
          chatId,
          appId: chat.appId,
          kind: "isolated" as const,
          ...(dormant && { dormant }),
          branch: workspace.branch,
          targetBranch: workspace.targetBranch,
          workspaceId: workspace.id,
          runtimeAppId: workspaceRuntimeId(workspace.id),
          writableTurnRunning,
          packageManager:
            dormant || unavailable
              ? null
              : await getWorkspacePackageManager(workspace),
          // Conservatively true while a turn runs: it may be writing (it may
          // not have edited anything yet), and the worktree can't be deleted
          // meanwhile, so skip running Git in the folder it writes to.
          hasUnmergedWork:
            unavailable ||
            writableTurnRunning ||
            (await hasUnmergedWork(workspace)),
          integration: {
            phase: workspace.integrationStatus,
            detail: workspace.integrationDetail,
            validation: workspace.validationJson,
            canRetry:
              !unavailable && selectIntegrationCapabilities(state).canRetry,
          },
        };
      }
      const branch = await gitCurrentBranch({
        path: getDyadAppPath(chat.app.path),
      }).catch(() => null);
      return {
        chatId,
        appId: chat.appId,
        kind: "original" as const,
        branch,
        targetBranch: null,
        workspaceId: null,
        runtimeAppId: chat.appId,
        writableTurnRunning,
        packageManager: null,
        hasUnmergedWork: false,
        integration: null,
      };
    },
  );

  createTypedHandler(
    workspaceContracts.getAppWorkspaceOverview,
    async (_, { appId }) => ({
      appId,
      isolationEnabled: isWorktreeIsolationEnabled(),
      writableChatIds: chatWorkspaceRegistry.getWritableChatIds(appId),
      workspaces: listWorkspacesForApp(appId)
        .filter(
          (workspace) =>
            workspace.status === "active" || workspace.status === "dormant",
        )
        .map((workspace) => ({
          chatId: workspace.chatId,
          workspaceId: workspace.id,
          branch: workspace.branch,
          phase: workspace.integrationStatus,
          ...(workspace.status === "dormant" && { dormant: true }),
        })),
    }),
  );

  createTypedHandler(
    workspaceContracts.listChatPreviewFiles,
    async (_, { chatId }) => {
      const appPath = await resolvePreviewFolder(chatId);
      // Forward slashes, as `get-app` lists them for the same parsers.
      return getFilesRecursively(appPath, appPath).map((file) =>
        normalizePath(file),
      );
    },
  );

  createTypedHandler(
    workspaceContracts.readChatPreviewFile,
    async (_, { chatId, filePath }) => {
      const appPath = await resolvePreviewFolder(chatId);
      try {
        return await readAppFileForEditor({
          rootPath: appPath,
          filePath: safeJoin(appPath, filePath),
          displayPath: filePath,
        });
      } catch (error) {
        if (isDyadError(error)) throw error;
        throw new DyadError("Failed to read file", DyadErrorKind.External, {
          cause: error,
        });
      }
    },
  );

  createTypedHandler(workspaceContracts.retryIntegration, async (_, input) => {
    await chatWorkspaceService.retryIntegration(input.chatId);
  });

  createTypedHandler(
    workspaceContracts.deleteChatWorkspace,
    async (_, input) => {
      await chatWorkspaceService.deleteChatWorkspace(input.chatId);
    },
  );

  createTypedHandler(
    workspaceContracts.getUndoBlockReason,
    async (_, { chatId, fromUserMessageId }) => {
      // Eligibility only needs the shared commit graph. Polling it must
      // not recreate a dormant checkout.
      const row = getWorkspaceForChat(chatId);
      if (row?.status === "dormant") {
        const original = await getOriginalAppPath(row.appId);
        if (!original) return "The app folder is unavailable.";
        return (
          await getWorkspaceTurnsToUndo(
            { ...row, path: original },
            fromUserMessageId,
          )
        ).blockedReason;
      }
      const workspace = getActiveWorkspaceForChat(chatId);
      // Undo/Retry refuse an unavailable worktree; keep both disabled.
      if (!workspace) return getUnavailableWorkspaceUndoReason(chatId);
      const { blockedReason } = await getWorkspaceTurnsToUndo(
        workspace,
        fromUserMessageId,
      );
      return blockedReason;
    },
  );

  createTypedHandler(workspaceContracts.undoTurns, async (_, input) =>
    undoIsolatedChatTurns(input),
  );
}
