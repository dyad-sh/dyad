import { z } from "zod";
import { defineContract, createClient } from "../contracts/core";
import { INTEGRATION_PHASES } from "../../workspace_integration/state";

// =============================================================================
// Isolated chat workspace schemas
// =============================================================================

export const WorkspaceIntegrationPhaseSchema = z.enum(INTEGRATION_PHASES);
export type WorkspaceIntegrationPhase = z.infer<
  typeof WorkspaceIntegrationPhaseSchema
>;

export const WorkspaceValidationCheckSchema = z.object({
  name: z.enum(["install", "type-check", "build", "test"]),
  outcome: z.enum(["passed", "failed", "missing", "skipped"]),
  summary: z.string(),
  output: z.string().optional(),
});
export type WorkspaceValidationCheckDto = z.infer<
  typeof WorkspaceValidationCheckSchema
>;

export const ChatWorkspaceStatusSchema = z.object({
  chatId: z.number(),
  appId: z.number(),
  /** Where the chat's writable turns run. */
  kind: z.enum(["original", "isolated"]),
  /**
   * Branch to show: the workspace branch, or the original folder's current
   * branch (null when it is showing an earlier version).
   */
  branch: z.string().nullable(),
  /** Branch an isolated workspace merges into. */
  targetBranch: z.string().nullable(),
  workspaceId: z.number().nullable(),
  dormant: z.boolean().optional(),
  /** Runtime id the preview for this chat uses. */
  runtimeAppId: z.number(),
  /** Whether a writable turn of this chat is running right now. */
  writableTurnRunning: z.boolean(),
  /**
   * Package manager the chat's worktree currently installs with;
   * null for the original folder or when unknown.
   */
  packageManager: z.enum(["npm", "pnpm"]).nullable(),
  /**
   * Whether deleting the worktree would leave work behind: commits not yet
   * merged into the target, or uncommitted changes (a stopped turn's edits
   * after an earlier merge). Conservatively true while a writable turn runs,
   * for an unavailable worktree, and when Git cannot tell. False for the
   * original folder.
   */
  hasUnmergedWork: z.boolean(),
  integration: z
    .object({
      phase: WorkspaceIntegrationPhaseSchema,
      detail: z.string().nullable(),
      validation: z.array(WorkspaceValidationCheckSchema).nullable(),
      canRetry: z.boolean(),
    })
    .nullable(),
});
export type ChatWorkspaceStatus = z.infer<typeof ChatWorkspaceStatusSchema>;

export const AppWorkspaceOverviewSchema = z.object({
  appId: z.number(),
  isolationEnabled: z.boolean(),
  /** Chats with a writable turn running right now. */
  writableChatIds: z.array(z.number()),
  workspaces: z.array(
    z.object({
      chatId: z.number(),
      workspaceId: z.number(),
      dormant: z.boolean().optional(),
      branch: z.string(),
      phase: WorkspaceIntegrationPhaseSchema,
    }),
  ),
});
export type AppWorkspaceOverview = z.infer<typeof AppWorkspaceOverviewSchema>;

// =============================================================================
// Contracts
// =============================================================================

const WorkspaceUndoTargetSchema = z.object({
  chatId: z.number().int().positive(),
  fromUserMessageId: z.number().int().positive(),
});

export const workspaceContracts = {
  preparePreview: defineContract({
    channel: "workspace:prepare-preview",
    input: z.object({ runtimeAppId: z.number().int().positive() }),
    output: z.void(),
  }),

  getChatWorkspaceStatus: defineContract({
    channel: "workspace:get-chat-status",
    input: z.object({ chatId: z.number().int().positive() }),
    output: ChatWorkspaceStatusSchema,
  }),

  getAppWorkspaceOverview: defineContract({
    channel: "workspace:get-app-overview",
    input: z.object({ appId: z.number().int().positive() }),
    output: AppWorkspaceOverviewSchema,
  }),

  /**
   * Files of the folder the chat's preview serves (its worktree's app
   * folder, or the app's own folder), relative to it: the preview's route
   * suggestions follow the code it shows.
   */
  listChatPreviewFiles: defineContract({
    channel: "workspace:list-preview-files",
    input: z.object({ chatId: z.number().int().positive() }),
    output: z.array(z.string()),
  }),

  /** Reads one file of that folder (route discovery reads router files). */
  readChatPreviewFile: defineContract({
    channel: "workspace:read-preview-file",
    input: z.object({
      chatId: z.number().int().positive(),
      filePath: z.string(),
    }),
    output: z.string(),
  }),

  retryIntegration: defineContract({
    channel: "workspace:retry-integration",
    input: z.object({ chatId: z.number().int().positive() }),
    output: z.void(),
  }),

  /**
   * Deletes a chat's worktree, merged or not, to free disk space. Unmerged
   * commits stay on its branch; uncommitted changes are discarded. Refused
   * while the chat's agent or a merge step is using it.
   */
  deleteChatWorkspace: defineContract({
    channel: "workspace:delete",
    input: z.object({ chatId: z.number().int().positive() }),
    output: z.void(),
  }),

  getUndoBlockReason: defineContract({
    channel: "workspace:get-undo-block-reason",
    input: WorkspaceUndoTargetSchema,
    output: z.string().nullable(),
  }),

  /**
   * Undo for a chat in an isolated workspace: reverts only the chat's own
   * commits from `fromUserMessageId` onward and removes those messages.
   */
  undoTurns: defineContract({
    channel: "workspace:undo-turns",
    input: WorkspaceUndoTargetSchema.extend({
      /**
       * Merge the revert into the target branch now (Undo). Retry passes
       * `false`: its replacement turn integrates the revert with its work,
       * so the target never briefly loses the change.
       */
      requestIntegration: z.boolean().optional(),
    }),
    output: z.object({ undoCommit: z.string().nullable() }),
  }),
} as const;

export const workspaceClient = createClient(workspaceContracts);
