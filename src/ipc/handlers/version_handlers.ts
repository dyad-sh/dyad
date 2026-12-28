import { db } from "../../db";
import { supportsSupabaseFunctionDeploys } from "@/supabase_admin/supabase_function_sync_skip";
import {
  getActiveWorkspaceForChat,
  getWorkspaceForChat,
} from "@/ipc/services/chat_workspace_store";
import { chatWorkspaceService } from "@/ipc/services/chat_workspace_service";
import { workspaceIntegrationQueue } from "@/ipc/services/workspace_integration_queue";
import { assertCanUndoChatTurn } from "@/ipc/utils/workspace_repair_history";
import {
  getTurnPrompt,
  isWorkspaceRepairPrompt,
  WORKSPACE_REPAIR_HISTORY_REASON,
} from "@/shared/workspace_repair_turn";
import { apps, chats, messages, versions } from "../../db/schema";
import { desc, eq, and, gt, gte, inArray, isNotNull, lt } from "drizzle-orm";
import {
  parseDyadCommitTrailers,
  WORKTREE_BRANCH_PREFIX,
} from "@/shared/dyad_commit_trailers";
import {
  isAncestorCommit,
  listBranchesContaining,
} from "@/ipc/utils/git_worktree_utils";
import {
  createRebuiltVersion,
  resolveRestoreToMessageTarget,
  sameRestoreTargetKey,
  type IsolatedRestorePlan,
  type RestoreToMessageResolution,
} from "@/ipc/services/isolated_restore_target";
import {
  describeValidationFailure,
  validateCommit,
} from "@/ipc/services/workspace_validation";
import type { GitCommit } from "../git_types";
import fs from "node:fs";
import path from "node:path";
import { getDyadAppPath } from "../../paths/paths";
import {
  appOperationCoordinator,
  readAppResource,
} from "../services/app_operation_coordinator";
import log from "electron-log";
import { createTypedHandler } from "./base";
import { versionContracts } from "../types/version";
import type {
  CheckoutVersionParamsSchema,
  RevertVersionParamsSchema,
  RestoreToMessageEligibility,
  RestoreToMessageParamsSchema,
  VersionCommandResult,
} from "../types/version";
import type { z } from "zod";
import type { SafeSender } from "../utils/safe_sender";

import { deployAllSupabaseFunctions } from "../../supabase_admin/supabase_utils";
import { readSettings } from "../../main/settings";
import {
  execGit,
  gitAddAll,
  gitCheckout,
  gitCommit,
  getGitUncommittedFilesWithStatus,
  gitStageToRevert,
  getCurrentCommitHash,
  gitCommitExists,
  gitCurrentBranch,
  gitLog,
  inspectRepositoryHealth,
  getChangedFilesForCommit,
  getFileAtCommit,
  getOldFileContent,
} from "../utils/git_utils";

import {
  getNeonClient,
  getNeonErrorMessage,
  getRetentionWindowFromError,
  isBranchLimitError,
  isRetentionWindowError,
} from "../../neon_admin/neon_management_client";
import { getConnectionUri } from "../../neon_admin/neon_context";
import {
  updatePostgresUrlEnvVar,
  updateDbPushEnvVar,
} from "../utils/app_env_var_utils";
import { storeDbTimestampAtCurrentVersion } from "../utils/neon_timestamp_utils";
import { waitForNeonOperations } from "../utils/neon_operations";
import { retryOnLocked } from "../utils/retryOnLocked";
import { sendTelemetryEvent } from "../utils/telemetry";
import {
  backupBranchName,
  deleteRestoreBackup,
  LeakedBackupsAtBranchLimitError,
  restoreDevelopmentBranch,
  type RestoreBackupCleanup,
  waitForRestoreDetach,
} from "../utils/neon_dev_branch";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { assertAppGitRepository } from "@/ipc/utils/app_git_repository";
import { syncCloudSandboxSnapshot } from "../utils/cloud_sandbox_provider";
import {
  DIFF_BINARY_PLACEHOLDER,
  DIFF_TOO_LARGE_PLACEHOLDER,
} from "@/shared/diff_placeholders";
import {
  blockNewStreamsForApp,
  blockNewStreamsForChat,
  cancelActiveStreamsForApp,
} from "./chat_stream_handlers";
import {
  beginAppChatActorMutation,
  waitForAppChatActorsIdle,
} from "@/ipc/services/chat_actor_service";
import type {
  IsolatedRestoreTargetKey,
  RestoreForkRecovery,
  RestoreRecovery,
} from "@/version_preview/state";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import { readStoredReferencedAppIds } from "../utils/mention_apps";
import { blockRecordingStart } from "../services/recording_registry";
import {
  getStoredTurnOutcome,
  getStoredTurnOutcomeForMessage,
  type StoredTurnMessage,
  type StoredTurnOutcome,
} from "@/ipc/utils/turn_outcome";

const logger = log.scope("version_handlers");

type RevertVersionParams = z.infer<typeof RevertVersionParamsSchema>;
type CheckoutVersionParams = z.infer<typeof CheckoutVersionParamsSchema>;
type RestoreToMessageParams = z.infer<typeof RestoreToMessageParamsSchema>;

interface VersionPreviewHandlerBridge {
  revertVersion?: (
    params: RevertVersionParams,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) => Promise<VersionCommandResult>;
  restoreToMessage?: (
    params: RestoreToMessageParams,
    sender?: SafeSender,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) => Promise<VersionCommandResult>;
  checkoutVersion?: (
    params: CheckoutVersionParams,
  ) => Promise<VersionCommandResult>;
}

const versionPreviewHandlerBridge: VersionPreviewHandlerBridge = {};

/**
 * Main-owned version-preview actor bridge. These handlers are installed with
 * the normal version handler registration so the actor and legacy integration
 * tests execute exactly the same mutation cores during the atomic migration.
 */
export const versionPreviewHandlerService = {
  revertVersion(
    params: RevertVersionParams,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) {
    if (!versionPreviewHandlerBridge.revertVersion) {
      throw new Error("Version handlers are not registered");
    }
    return versionPreviewHandlerBridge.revertVersion(params, onRestoreProgress);
  },
  restoreToMessage(
    params: RestoreToMessageParams,
    sender?: SafeSender,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) {
    if (!versionPreviewHandlerBridge.restoreToMessage) {
      throw new Error("Version handlers are not registered");
    }
    return versionPreviewHandlerBridge.restoreToMessage(
      params,
      sender,
      onRestoreProgress,
    );
  },
  checkoutVersion(params: CheckoutVersionParams) {
    if (!versionPreviewHandlerBridge.checkoutVersion) {
      throw new Error("Version handlers are not registered");
    }
    return versionPreviewHandlerBridge.checkoutVersion(params);
  },
  /** Finds or creates an interrupted restore-to-message's fork. */
  finishRestoreFork(input: {
    appId: number;
    fork: RestoreForkRecovery;
    completedHead: string;
  }): Promise<number> {
    return finishRestoreFork(input);
  },
};

// Guard against dumping binary blobs or huge files into the renderer's diff
// editor. Binary files render as garbage and large files hurt performance.
const MAX_DIFF_CONTENT_BYTES = 1_000_000; // ~1 MB

function sanitizeDiffContent(content: string): string {
  // Size guard first: content.length is an O(1) check that short-circuits
  // oversized files before the O(N) NUL scan / byte-length traversal below.
  // Fast-path: every UTF-8 character is at least 1 byte, so if the string
  // length already exceeds the limit, the byte length must too — which lets us
  // skip the Buffer.byteLength traversal for large files entirely.
  if (
    content.length > MAX_DIFF_CONTENT_BYTES ||
    Buffer.byteLength(content, "utf-8") > MAX_DIFF_CONTENT_BYTES
  ) {
    return DIFF_TOO_LARGE_PLACEHOLDER;
  }
  // A NUL byte is a strong signal the file is binary.
  if (/\u0000/.test(content)) {
    return DIFF_BINARY_PLACEHOLDER;
  }
  return content;
}

/**
 * Builds a user-facing warning for when the code was restored but the Neon
 * database could not be. The retention-window case (the database snapshot is
 * older than Neon keeps history for, e.g. 6 hours on the free plan) gets a
 * dedicated explanation since it isn't an unexpected failure.
 */
function getDatabaseRestoreWarning(error: unknown): string {
  if (error instanceof LeakedBackupsAtBranchLimitError) {
    return error.message;
  }
  if (isRetentionWindowError(error)) {
    const window = getRetentionWindowFromError(error);
    return (
      "Restored your code to this version, but the database could not be restored: " +
      `this version is older than your database's restore window${
        window ? ` (${window})` : ""
      }. ` +
      "Neon's free plan only keeps a limited window of database history, so this " +
      "snapshot has expired. Your current database was left unchanged."
    );
  }
  if (isBranchLimitError(error)) {
    return (
      "Restored your code to this version, but the database could not be restored: " +
      "your Neon project has reached its plan's branch limit. Delete a branch you no " +
      "longer need in the Neon console, or upgrade your Neon plan, then try again. " +
      "Your current database was left unchanged."
    );
  }
  return `Could not restore the database because of an error: ${getNeonErrorMessage(
    error,
  )}`;
}

function appendWarning(existing: string, addition: string): string {
  return existing ? `${existing}\n${addition}` : addition;
}

interface SupabaseRedeployTarget {
  appPath: string;
  supabaseProjectId: string;
  supabaseOrganizationSlug: string | null;
}

/**
 * Redeploy every function after a revert/restore has released its exclusive
 * claims. Running the upload inside them would block other chats, checkpoints
 * and test setup for its whole duration; the deploy takes its own
 * `supabase-functions` claim and releases its preparation claims once the
 * restored tree is captured. Returns a warning for the command notification.
 */
async function redeploySupabaseFunctionsAfterRevert(
  appId: number,
  target: SupabaseRedeployTarget | null,
): Promise<string | undefined> {
  if (!target) return undefined;
  try {
    logger.info(
      `Re-deploying all Supabase edge functions for app ${appId} after revert`,
    );
    const settings = readSettings();
    const deployErrors = await deployAllSupabaseFunctions({
      appId,
      appPath: target.appPath,
      supabaseProjectId: target.supabaseProjectId,
      supabaseOrganizationSlug: target.supabaseOrganizationSlug,
      skipPruneEdgeFunctions: settings.skipPruneEdgeFunctions ?? false,
    });
    if (deployErrors.length > 0) {
      // The code has been reverted; only function deployment is out of sync.
      const warning = `Some Supabase functions failed to deploy after revert: ${deployErrors.join(", ")}`;
      logger.warn(warning);
      return warning;
    }
    logger.info(
      `Successfully re-deployed all Supabase edge functions for app ${appId}`,
    );
    return undefined;
  } catch (error) {
    const warning = `Error re-deploying Supabase edge functions after revert: ${error}`;
    logger.warn(warning);
    return warning;
  }
}

const pendingNeonBackupCleanups = new Set<Promise<void>>();

/**
 * Deletes a restore's Neon backup in the background, once the revert has
 * released its claims. Neon must first detach the restored branch from the
 * backup, which can take up to two minutes; that wait holds no claim, so
 * another undo, a version checkout or any other work on the app goes ahead
 * meanwhile. Only the delete and sweep that follow take the provider claim,
 * briefly, as they change the app's Neon project.
 */
function scheduleNeonBackupCleanup(
  appId: number,
  cleanup: RestoreBackupCleanup | null,
): void {
  if (!cleanup) return;
  const startedAt = Date.now();
  const report = (outcome: string) =>
    sendTelemetryEvent("neon:backup-cleanup", {
      outcome,
      durationMs: Date.now() - startedAt,
    });
  const task: Promise<void> = (async () => {
    const detach = await waitForRestoreDetach(cleanup);
    if (detach !== "detached") {
      report(detach === "timed-out" ? "detach-timed-out" : "detach-error");
      return;
    }
    const { backupDeleted } = await appOperationCoordinator.run(
      { appId, operation: "neon-backup-cleanup", resources: ["provider"] },
      () => deleteRestoreBackup(cleanup),
    );
    report(backupDeleted ? "deleted" : "delete-failed");
  })()
    .catch((error) => {
      // E.g. the app was deleted before the claim was granted.
      report("skipped");
      logger.warn(
        `Skipped cleaning up the Neon backup for app ${appId}: ${getNeonErrorMessage(error)}`,
      );
    })
    .finally(() => pendingNeonBackupCleanups.delete(task));
  pendingNeonBackupCleanups.add(task);
}

/** Waits for background Neon backup cleanups; for tests. */
export async function settleNeonBackupCleanups(): Promise<void> {
  await Promise.all(pendingNeonBackupCleanups);
}

function withRedeployWarning<
  Result extends ReturnType<typeof versionCommandResult>,
>(result: Result, warning: string | undefined, prefix = ""): Result {
  if (!warning) return result;
  return {
    ...result,
    notification:
      result.notification?.kind === "warning"
        ? {
            kind: "warning",
            message: appendWarning(result.notification.message, warning),
          }
        : { kind: "warning", message: `${prefix}${warning}` },
  };
}

const INTERRUPTED_GENERATION_WARNING =
  "An in-progress generation was cancelled during this restore attempt. Re-submit its prompt to continue.";
const INTERRUPTED_CHECKPOINT_NOTICE =
  "Partial changes from the interrupted generation were saved as an [Interrupted] version in Version History.";
const PAUSED_SUPERSEDED_MERGES_NOTICE =
  "Newer responses from this chat that were still merging were paused; retry the merge in that chat to add them.";

function versionRuntimeAction(
  app: typeof apps.$inferSelect,
  changedCodebase: boolean,
): "none" | "restart" {
  if (!changedCodebase) return "none";
  return readSettings().runtimeMode2 === "cloud" || app.neonProjectId
    ? "restart"
    : "none";
}

function versionCommandResult({
  repositoryOutcome = "target-applied",
  notification = null,
  runtimeAction = "none",
  affectedChatId = null,
  createdChatId = null,
}: {
  repositoryOutcome?: "target-applied" | "unchanged";
  notification?: {
    kind: "success" | "warning";
    message: string;
  } | null;
  runtimeAction?: "none" | "restart";
  affectedChatId?: number | null;
  createdChatId?: number | null;
}) {
  return {
    repositoryOutcome,
    notification,
    runtimeAction,
    affectedChatId,
    createdChatId,
  };
}

function appendInterruptedGenerationWarning(
  warningMessage: string,
  didCancelStreams: boolean,
): string {
  return didCancelStreams
    ? appendWarning(warningMessage, INTERRUPTED_GENERATION_WARNING)
    : warningMessage;
}

type RestoreMessageCommitMetadata = StoredTurnMessage;

async function getRestoreTargetTurnOutcome({
  chatMessages,
  targetIndex,
}: {
  chatMessages: RestoreMessageCommitMetadata[];
  targetIndex: number;
}): Promise<StoredTurnOutcome> {
  const target = chatMessages[targetIndex];
  if (!target || target.role !== "user") return "unknown";

  return getStoredTurnOutcome(target, chatMessages[targetIndex + 1]);
}

function resolveTargetCommitHash({
  chatMessages,
  targetIndex,
  initialCommitHash,
}: {
  chatMessages: RestoreMessageCommitMetadata[];
  targetIndex: number;
  initialCommitHash: string | null;
}): string | null {
  // Primary signal: the assistant response stores the commit that was current
  // when the target turn started.
  for (let index = targetIndex + 1; index < chatMessages.length; index++) {
    const message = chatMessages[index];
    if (message.role === "assistant") {
      if (message.sourceCommitHash) {
        return message.sourceCommitHash;
      }
      break;
    }
  }

  // Fallback: the preceding assistant's final commit is the state immediately
  // before the target user message.
  for (let index = targetIndex - 1; index >= 0; index--) {
    const message = chatMessages[index];
    if (message.role === "assistant" && message.commitHash) {
      return message.commitHash;
    }
  }

  return initialCommitHash;
}

async function resolveRestoreRef({
  appPath,
  targetBranchName,
}: {
  appPath: string;
  targetBranchName?: string;
}): Promise<{
  currentBranch: string | null;
  revertRef: string;
  currentCommitHash: string;
}> {
  const currentBranch = await gitCurrentBranch({ path: appPath });
  if (!currentBranch && !targetBranchName) {
    throw new DyadError(
      "Cannot restore while viewing a historical version. Close the version " +
        "preview to return to your branch, then try again.",
      DyadErrorKind.Conflict,
    );
  }
  const revertRef = currentBranch ?? targetBranchName!;
  const currentCommitHash = await getCurrentCommitHash({
    path: appPath,
    ref: revertRef,
  });
  return { currentBranch, revertRef, currentCommitHash };
}

async function syncCloudSandboxSnapshotBestEffort(appId: number) {
  try {
    await syncCloudSandboxSnapshot({ appId });
  } catch (error) {
    logger.warn(
      `Cloud sandbox sync failed after version operation for app ${appId}:`,
      error,
    );
  }
}

function normalizeVersionNote(note: string | null): string | null {
  const trimmed = note?.trim();
  return trimmed ? trimmed : null;
}

async function getVersionAppPath(appId: number): Promise<string> {
  const app = await db.query.apps.findFirst({
    where: eq(apps.id, appId),
  });

  if (!app) {
    throw new DyadError("App not found", DyadErrorKind.NotFound);
  }

  const appPath = getDyadAppPath(app.path);
  await assertAppGitRepository(appPath);

  return appPath;
}

async function assertVersionExists({
  appPath,
  versionId,
}: {
  appPath: string;
  versionId: string;
}) {
  const exists = await gitCommitExists({
    path: appPath,
    commitHash: versionId,
  });
  if (!exists) {
    throw new DyadError("Version not found", DyadErrorKind.NotFound);
  }
}

async function upsertVersionMetadata({
  appId,
  versionId,
  isFavorite,
  note,
}: {
  appId: number;
  versionId: string;
  isFavorite?: boolean;
  note?: string | null;
}) {
  const appPath = await getVersionAppPath(appId);
  await assertVersionExists({ appPath, versionId });

  const normalizedNote =
    note === undefined ? undefined : normalizeVersionNote(note);

  const [versionMetadata] = await db
    .insert(versions)
    .values({
      appId,
      commitHash: versionId,
      // Insert means this is the first metadata touch for the version. For an
      // absent row, defaults for omitted fields preserve the intended baseline.
      isFavorite: isFavorite ?? false,
      note: normalizedNote ?? null,
    })
    .onConflictDoUpdate({
      target: [versions.appId, versions.commitHash],
      set: {
        ...(isFavorite === undefined ? {} : { isFavorite }),
        ...(normalizedNote === undefined ? {} : { note: normalizedNote }),
        updatedAt: new Date(),
      },
    })
    .returning({
      isFavorite: versions.isFavorite,
      note: versions.note,
    });

  return {
    oid: versionId,
    isFavorite: versionMetadata.isFavorite,
    note: versionMetadata.note,
  };
}

/**
 * Restores the preview branch to a version's point in time, and waits until
 * Neon has finished: the app is switched to the branch right after, and must
 * not read the previously viewed version's data.
 */
async function restoreBranchForPreview({
  appId,
  dbTimestamp,
  neonProjectId,
  previewBranchId,
  developmentBranchId,
}: {
  appId: number;
  dbTimestamp: string;
  neonProjectId: string;
  previewBranchId: string;
  developmentBranchId: string;
}): Promise<void> {
  const neonClient = await getNeonClient();
  const { data } = await retryOnLocked(
    () =>
      neonClient.restoreProjectBranch(neonProjectId, previewBranchId, {
        source_branch_id: developmentBranchId,
        source_timestamp: dbTimestamp,
      }),
    `Restore preview branch ${previewBranchId} for app ${appId}`,
  );
  await waitForNeonOperations({
    neonClient,
    projectId: neonProjectId,
    operations: data.operations,
  });
}

/**
 * Reverts the app's codebase (and Neon DB / Supabase functions / cloud sandbox)
 * to the given version. This does NOT modify any chat messages or acquire app
 * resources; callers coordinate repository, provider, and runtime config.
 */
async function revertCodebaseToVersion({
  appId,
  app,
  appPath,
  previousVersionId,
  targetBranchName,
  preserveDirtyTree = false,
  revertMessage,
  onRestoreProgress,
  onSupabaseRedeployNeeded,
  onNeonBackupCleanupNeeded,
}: {
  appId: number;
  app: typeof apps.$inferSelect;
  appPath: string;
  previousVersionId: string;
  targetBranchName?: string;
  preserveDirtyTree?: boolean;
  /** The revert commit's message, when it should not name `previousVersionId`. */
  revertMessage?: string;
  onRestoreProgress?: (progress: RestoreRecovery) => void;
  /**
   * Called once the working tree is restored. Callers redeploy after releasing
   * their claims, including when a later step of the operation fails.
   */
  onSupabaseRedeployNeeded?: (target: SupabaseRedeployTarget) => void;
  /** Called after a restore whose Neon backup can be deleted later. */
  onNeonBackupCleanupNeeded?: (cleanup: RestoreBackupCleanup) => void;
}): Promise<{
  successMessage: string;
  warningMessage: string;
  restoreCompletion: Extract<
    RestoreRecovery,
    { repositoryOutcome: "target-applied" }
  > & { nextStep: "chat-mutation" };
  preservedInterruptedChanges: boolean;
}> {
  let successMessage = "Restored version";
  let warningMessage = "";

  const { currentBranch, revertRef, currentCommitHash } =
    await resolveRestoreRef({
      appPath,
      targetBranchName,
    });
  const restoreFacts = {
    preRestoreHead: currentCommitHash,
    preRestoreBranch: targetBranchName ?? currentBranch,
    targetHead: previousVersionId,
  } as const;

  // Restores rewrite the index and working tree. In particular, preserving an
  // interrupted turn stages and commits the entire tree, which Git can treat as
  // resolving conflicts or completing an unrelated merge/cherry-pick. Refuse
  // every restore while Git owns the repository for another operation, before
  // emitting progress or making any mutation.
  const repositoryHealth = await inspectRepositoryHealth({ path: appPath });
  if (repositoryHealth.unmergedFiles.length > 0) {
    throw new DyadError(
      "Cannot revert: repository has unresolved file conflicts.",
      DyadErrorKind.Conflict,
    );
  }
  if (repositoryHealth.operationInProgress) {
    throw new DyadError(
      `Cannot revert: a Git ${repositoryHealth.operationInProgress} is in progress. Finish or cancel it outside Dyad, then try again.`,
      DyadErrorKind.Conflict,
    );
  }

  const checkpointGitStep = (
    nextStep:
      | "preparing"
      | "preserve-dirty-tree"
      | "checkout-branch"
      | "hard-reset"
      | "soft-reset"
      | "commit",
  ) => onRestoreProgress?.({ ...restoreFacts, nextStep });
  // Detached HEAD (e.g. the Version pane has a historical version checked out)
  // has no branch to anchor the revert commit to. Callers that legitimately
  // operate while detached (the Version-pane restore) pass an explicit
  // `targetBranchName` so the commit lands on the live branch. Without one, the
  // revert commit would be created on the detached HEAD and then abandoned when
  // the saved branch is checked out again, silently discarding the restore. Bail
  // out with a clear message instead of doing the work only to throw it away.
  // A cancelled stream may leave partial writes behind. Preserve that
  // interrupted turn before reverting when the caller can prove the dirty tree
  // belongs to a durably cancelled turn. Other restore and checkout paths keep
  // their prior dirty-tree conflict behavior instead of silently committing
  // manual edits.
  let detachedCheckpointCommit: string | null = null;
  let preservedInterruptedChanges = false;
  if (preserveDirtyTree && !repositoryHealth.isClean) {
    // Stage everything first so untracked files (e.g. a newly added
    // pnpm-workspace.yaml) are included. With native git, `git commit` only
    // commits staged changes, so without this the commit would fail with
    // "nothing added to commit but untracked files present" and the revert
    // would abort.
    //
    // We commit the whole dirty tree (rather than only stream-written files)
    // because the interrupted turn's writes cannot be reliably distinguished
    // from any pre-existing edits. This never loses work: the changes are
    // captured in a recoverable checkpoint commit that stays in history between
    // the target version and the revert commit, so the user can get back to it
    // via the Version pane. Log exactly what was captured so the side effect is
    // transparent rather than silent.
    const preservedFiles = await getGitUncommittedFilesWithStatus({
      path: appPath,
    });
    const preservedUserVisibleFiles = preservedFiles
      .map((f) => `${f.status} ${f.path}`)
      .join(", ");
    logger.log(
      `Preserving dirty tree in a checkpoint commit before restoring app ${appId}. ` +
        `User-visible uncommitted file(s): ${preservedFiles.length}` +
        (preservedUserVisibleFiles ? ` (${preservedUserVisibleFiles})` : "") +
        ". Dyad-managed runtime files may also be included in the checkpoint.",
    );
    checkpointGitStep("preserve-dirty-tree");
    await gitAddAll({ path: appPath });
    const checkpointCommit = await gitCommit({
      path: appPath,
      message:
        "[Interrupted] Saved partial changes before restoring to an earlier version",
    });
    preservedInterruptedChanges = true;
    if (!currentBranch) {
      detachedCheckpointCommit = checkpointCommit;
    }
  }

  if (!preserveDirtyTree) {
    const userVisibleChanges = await getGitUncommittedFilesWithStatus({
      path: appPath,
    });
    if (userVisibleChanges.length > 0) {
      throw new DyadError(
        "Cannot revert: working tree has uncommitted changes.",
        DyadErrorKind.Conflict,
      );
    }
  }

  if (currentBranch !== revertRef) {
    const [checkoutStartBranch, checkoutStartHead] = await Promise.all([
      gitCurrentBranch({ path: appPath }),
      getCurrentCommitHash({ path: appPath }),
    ]);
    checkpointGitStep("checkout-branch");
    try {
      await gitCheckout({
        path: appPath,
        ref: revertRef,
      });
    } catch (error) {
      try {
        const [branchAfterFailure, headAfterFailure] = await Promise.all([
          gitCurrentBranch({ path: appPath }),
          getCurrentCommitHash({ path: appPath }),
        ]);
        if (
          !preservedInterruptedChanges &&
          branchAfterFailure === checkoutStartBranch &&
          headAfterFailure === checkoutStartHead
        ) {
          onRestoreProgress?.({
            repositoryOutcome: "unchanged",
            nextStep: "completed",
          });
        }
      } catch (probeError) {
        logger.warn(
          `Could not inspect repository state after checkout failed for app ${appId}; preserving the original checkout error.`,
          probeError,
        );
      }
      throw error;
    }
  }

  // When the interrupted writes were checkpointed from a detached historical
  // preview, carry that exact tree onto the live branch before restoring. This
  // keeps the checkpoint discoverable in Version History and avoids asking Git
  // to checkout the branch over conflicting dirty files.
  if (detachedCheckpointCommit) {
    const hasStagedCheckpointChanges = await gitStageToRevert({
      path: appPath,
      targetOid: detachedCheckpointCommit,
      onBeforeReset: ({ nextStep }) => checkpointGitStep(nextStep),
    });
    if (hasStagedCheckpointChanges) {
      checkpointGitStep("commit");
      await gitCommit({
        path: appPath,
        message:
          "[Interrupted] Saved partial changes before restoring to an earlier version",
      });
    }
  }

  if (app.neonProjectId && app.neonDevelopmentBranchId) {
    // We are going to add a new commit on top, so let's store
    // the current timestamp at the current version.
    await storeDbTimestampAtCurrentVersion({
      appId,
    });
  }

  const hasStagedRevertChanges = await gitStageToRevert({
    path: appPath,
    targetOid: previousVersionId,
    onBeforeReset: ({ nextStep }) => checkpointGitStep(nextStep),
  });
  if (hasStagedRevertChanges) {
    checkpointGitStep("commit");
    await gitCommit({
      path: appPath,
      message:
        revertMessage ??
        `Reverted all changes back to version ${previousVersionId}`,
    });
  }
  // Record where the branch ended up as soon as Git is done, before any
  // provider or chat work: a restart from here on must not repeat the
  // revert, and a restore-to-message resumed from here forks at this commit.
  const restoreCompletion = {
    ...restoreFacts,
    completedHead: await getCurrentCommitHash({ path: appPath }),
    repositoryOutcome: "target-applied",
    nextStep: "chat-mutation",
  } as const;
  onRestoreProgress?.(restoreCompletion);

  if (app.neonProjectId && app.neonDevelopmentBranchId) {
    const version = await db.query.versions.findFirst({
      where: and(
        eq(versions.appId, appId),
        eq(versions.commitHash, previousVersionId),
      ),
    });
    if (version && version.neonDbTimestamp) {
      try {
        const { cleanup } = await restoreDevelopmentBranch({
          appId,
          projectId: app.neonProjectId,
          developmentBranchId: app.neonDevelopmentBranchId,
          timestamp: version.neonDbTimestamp,
          backupName: backupBranchName(currentCommitHash),
        });
        if (cleanup) onNeonBackupCleanupNeeded?.(cleanup);
        // Update all versions which have a newer DB timestamp than the version we're restoring to
        // and remove their DB timestamp.
        await db
          .update(versions)
          .set({ neonDbTimestamp: null })
          .where(
            and(
              eq(versions.appId, appId),
              gt(versions.neonDbTimestamp, version.neonDbTimestamp),
            ),
          );
        // Only claim the database was included when the restore actually
        // succeeded. Setting this after the catch would wrongly report
        // "(including database)" even when the Neon restore failed and
        // `warningMessage` was set.
        successMessage =
          "Successfully restored to version (including database)";
      } catch (error) {
        logger.error(
          "Error restoring Neon development branch during revert:",
          getNeonErrorMessage(error),
        );
        // Use the shared helper so the retention-window case gets its
        // user-friendly explanation instead of a raw error string.
        warningMessage = getDatabaseRestoreWarning(error);
        // Do not throw, so we can finish switching the postgres branch
        // It might throw because they picked a timestamp that's too old.
      }
    }
    try {
      await switchPostgresToDevelopmentBranch({
        neonProjectId: app.neonProjectId,
        neonDevelopmentBranchId: app.neonDevelopmentBranchId,
        appPath: app.path,
      });
    } catch (error) {
      // The git revert has already been committed at this point, so throwing
      // here would leave the code restored while the caller (revertVersion /
      // restore-to-message) skips its chat-state updates and reports failure.
      // Surface this as a warning so the restore still completes; only pointing
      // the app at the development database failed.
      logger.error(
        "Error switching Postgres to the development branch after revert:",
        getNeonErrorMessage(error),
      );
      warningMessage = appendWarning(
        warningMessage,
        "Restored your code to this version, but could not switch the app's " +
          `database connection back to the development branch: ${getNeonErrorMessage(
            error,
          )}. Please check your app's database connection before relying on its data.`,
      );
    }
  }
  if (
    app.supabaseProjectId &&
    supportsSupabaseFunctionDeploys(app.supabaseProjectId)
  ) {
    onSupabaseRedeployNeeded?.({
      appPath,
      supabaseProjectId: app.supabaseProjectId,
      supabaseOrganizationSlug: app.supabaseOrganizationSlug ?? null,
    });
  }
  // The restored working tree no longer matches any existing CLI transcript.
  // Keep visible history, but require a fresh explicit session after undo.
  await db
    .update(chats)
    .set({ claudeSessionState: "interrupted" })
    .where(
      and(
        eq(chats.appId, appId),
        eq(chats.executionBackend, "claude-code"),
        isNotNull(chats.claudeSessionId),
      ),
    );
  await syncCloudSandboxSnapshotBestEffort(appId);

  onRestoreProgress?.(restoreCompletion);

  return {
    successMessage,
    warningMessage,
    restoreCompletion,
    preservedInterruptedChanges,
  };
}

/**
 * Whether a squash of this chat's worktree work is on `ref`: the branch being
 * restored, not a detached HEAD the Version pane may have checked out.
 */
async function hasIntegratedSquash({
  appPath,
  chatId,
  ref,
}: {
  appPath: string;
  chatId: number;
  ref: string;
}): Promise<boolean> {
  // `--grep` matches any line, the subject included, so it only narrows the
  // candidates; the trailer parser decides.
  const result = await execGit(
    ["log", "--format=%B%x00", `--grep=^Dyad-Chat: ${chatId}$`, ref, "--"],
    appPath,
  );
  return (
    result.exitCode === 0 &&
    result.stdout
      .split("\0")
      .some((message) => parseDyadCommitTrailers(message).chatId === chatId)
  );
}

/**
 * Whether `commit` was written in a chat's worktree: only commits made there
 * carry a `Dyad-Chat` trailer (Local Agent and Build-mode turns, merges,
 * undos, and squashes).
 */
async function isWorktreeCheckpoint({
  appPath,
  commit,
}: {
  appPath: string;
  commit: string;
}): Promise<boolean> {
  const result = await execGit(
    ["show", "-s", "--format=%B", commit, "--"],
    appPath,
  );
  return (
    result.exitCode === 0 &&
    parseDyadCommitTrailers(result.stdout).chatId !== null
  );
}

function staleIsolatedRestoreError(): DyadError {
  return new DyadError(
    "The app's history changed since you confirmed this restore. Open Restore to this point again to review what it changes now.",
    DyadErrorKind.Conflict,
  );
}

function mainFolderDirtyReason(files: readonly { path: string }[]): string {
  const listed = files
    .slice(0, 5)
    .map((file) => file.path)
    .join(", ");
  return `The app's main folder has uncommitted changes (${listed}${files.length > 5 ? ", …" : ""}). Commit or discard them, then restore again.`;
}

/**
 * Checks an isolated chat's restore target before (and again while) running
 * it. Returns the plan, or null when the message's changes were made in the
 * app's own folder (the ordinary restore applies). Refuses a target that is
 * unavailable, differs from what the user confirmed, or would overwrite
 * uncommitted files in the app's folder.
 */
async function assertIsolatedRestoreReady({
  appPath,
  resolution,
  expected,
}: {
  appPath: string;
  resolution: RestoreToMessageResolution;
  expected: IsolatedRestoreTargetKey | undefined;
}): Promise<IsolatedRestorePlan | null> {
  if (resolution.kind === "unavailable") {
    throw new DyadError(resolution.reason, DyadErrorKind.Precondition);
  }
  if (resolution.kind === "shared") {
    if (expected) throw staleIsolatedRestoreError();
    return null;
  }
  if (!expected || !sameRestoreTargetKey(resolution.plan.key, expected)) {
    throw staleIsolatedRestoreError();
  }
  const dirty = await getGitUncommittedFilesWithStatus({ path: appPath });
  if (dirty.length > 0) {
    throw new DyadError(mainFolderDirtyReason(dirty), DyadErrorKind.Conflict);
  }
  return resolution.plan;
}

async function assertRebuiltVersionPasses({
  appPath,
  commit,
  baselineCommit,
}: {
  appPath: string;
  commit: string;
  baselineCommit: string;
}): Promise<void> {
  const validation = await validateCommit({ appPath, commit, baselineCommit });
  if (validation.passed) return;
  throw new DyadError(
    `Dyad rebuilt the app as it was before this message, but that version didn't pass its checks, so nothing was restored. ${describeValidationFailure(validation.checks)}${validation.transientFailure ? " The check may pass if you try again." : ""}`,
    DyadErrorKind.Precondition,
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function isolatedRevertMessage(plan: IsolatedRestorePlan): string {
  const base =
    plan.target.kind === "rebuilt"
      ? `Puts back the files of ${plan.parent.slice(0, 10)} plus the ${plural(plan.keptTurnCount, "earlier response")} of ${plan.squash.slice(0, 10)} that came before the restored message.`
      : `Puts back the files of ${plan.target.commit.slice(0, 10)}.`;
  return [
    `Restore ${plan.branch} to before a chat's message`,
    "",
    `${base} Every later version stays in the history.`,
  ].join("\n");
}

function isolatedRestoreSummary(plan: IsolatedRestorePlan): string {
  return plan.laterCommitCount + plan.droppedTurnCount > 0
    ? ` Changes that landed on ${plan.branch} after it were rolled back; they stay in Version History.`
    : "";
}

export const RESTORE_PAUSED_MERGE_REASON =
  "The app was restored to before an earlier response from this chat, so Dyad stopped merging this chat's newer work. Retry the merge to add it on top of the restored version.";

/**
 * An isolated restore rolls the branch back to before a chat's response, but
 * that chat's newer responses may still be merging: the attempt would merge
 * the restore and land them on top, bringing back work the user just rolled
 * back. Pause those attempts; Retry merge lands them on purpose. `chatIds`
 * are the chat restored in and, for a fork, the chat whose worktree made the
 * squash. Call under the restore's repository claim, so no fast-forward lands
 * in between. Returns how many merges were paused.
 */
function pauseMergesSupersededByRestore(
  plan: IsolatedRestorePlan,
  chatIds: number[],
): number {
  let paused = 0;
  for (const chatId of new Set(chatIds)) {
    const workspace = getActiveWorkspaceForChat(chatId);
    if (workspace?.targetBranch !== plan.branch) continue;
    if (
      workspaceIntegrationQueue.pauseSupersededAttempt(
        workspace.id,
        RESTORE_PAUSED_MERGE_REASON,
      )
    ) {
      paused++;
    }
  }
  return paused;
}

type ChatRow = typeof chats.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

/**
 * Creates the forked chat with copies of the messages before the restored
 * one, atomically. Inserted directly (instead of through the createChat
 * handler) so `initialCommitHash` is the intended version rather than
 * whatever createChat would capture; one transaction never leaves an
 * orphaned, empty fork behind. better-sqlite3 transactions are synchronous,
 * so this uses the sync query API (`.get()`/`.run()`).
 */
function insertForkedChat({
  appId,
  sourceChat,
  messagesBefore,
  initialCommitHash,
  restoreOperationId,
}: {
  appId: number;
  sourceChat: ChatRow;
  messagesBefore: readonly MessageRow[];
  initialCommitHash: string | null;
  restoreOperationId: string | null;
}): ChatRow {
  // Keep `null` (rather than `[]`) when there is nothing to carry over so
  // forked chats match the shape of freshly created ones.
  const storedReferencedAppIds = readStoredReferencedAppIds(
    sourceChat.referencedAppIds,
  );
  const forkReferencedAppIds =
    storedReferencedAppIds.length > 0 ? storedReferencedAppIds : null;

  // Compile-time guard so a new column added to the `messages` schema in
  // db/schema.ts isn't silently dropped when copying messages into the
  // forked chat. Every column must be classified below as either copied
  // (in the `.map` further down) or intentionally excluded; adding a
  // column to the schema without listing it here becomes a type error.
  type CopiedMessageColumn =
    | "role"
    | "content"
    | "approvalState"
    | "sourceCommitHash"
    | "commitHash"
    | "requestId"
    | "maxTokensUsed"
    | "model"
    | "inferenceSource"
    | "aiMessagesJson"
    | "isCompactionSummary"
    | "createdAt";
  // Deliberately not copied from the source message:
  //  - `id`: autoIncrement primary key, generated per inserted row.
  //  - `chatId`: set to the newly created chat below.
  //  - `usingFreeAgentModeQuota`: reset to false (see note below).
  //  - `userInputRequestId` / `chatTurnIntentId`: live delivery dedupe
  //    keys, not message data.
  type ExcludedMessageColumn =
    | "id"
    | "chatId"
    | "usingFreeAgentModeQuota"
    | "userInputRequestId"
    | "chatTurnIntentId";
  // If a column is neither copied nor excluded, this `Exclude` is no
  // longer `never` and the assignment fails to compile, flagging the
  // unclassified column.
  const _assertAllMessageColumnsHandled: Exclude<
    keyof MessageRow,
    CopiedMessageColumn | ExcludedMessageColumn
  > extends never
    ? true
    : never = true;
  void _assertAllMessageColumnsHandled;

  const messagesBeforeInInsertOrder = [...messagesBefore].sort(
    (a, b) => a.id - b.id,
  );
  return db.transaction((tx) => {
    const createdChat = tx
      .insert(chats)
      .values({
        appId,
        // Carry over the original chat's title so the fork is tied to the
        // conversation it came from without storing an English-only suffix.
        // An untitled original keeps the fork untitled, and the renderer's
        // localized fallback title handles display.
        title: sourceChat.title,
        chatMode: sourceChat.chatMode,
        modelSelection: sourceChat.modelSelection,
        executionBackend: sourceChat.executionBackend,
        // A fork starts a fresh CLI session with copied visible history,
        // never resumes the original session against restored files.
        claudeSessionState: null,
        initialCommitHash,
        // Carry over the sticky referenced apps. The fork copies the
        // history containing the `@app:` mentions, so dropping these
        // would leave the mention visible while the next agent turn
        // silently lost read access to that app. We copy the whole set
        // rather than re-deriving it from the copied messages: these ids
        // exist precisely because message text is not a reliable source
        // (compaction rewrites history), and the fork's chip row shows
        // every carried-over app with a way to detach it.
        referencedAppIds: forkReferencedAppIds,
        restoreOperationId,
      })
      .returning()
      .get();

    // Copy all messages that came before the target message into the new
    // chat, preserving display ordering via `createdAt` while inserting
    // in original ID order. Compaction summaries are deliberately
    // backdated for display but must keep their identity boundary after
    // the user turn that triggered them. Copies keep `commitHash`: an
    // isolated turn's checkpoint names its original turn, which is how a
    // later restore in the fork finds where that turn landed.
    if (messagesBeforeInInsertOrder.length > 0) {
      tx.insert(messages)
        .values(
          // IMPORTANT: keep this field list in sync with the `messages`
          // table schema in db/schema.ts. New columns are NOT copied
          // automatically — add them here (or make a conscious decision to
          // omit them, like `usingFreeAgentModeQuota` below) when the
          // schema changes. The `_assertAllMessageColumnsHandled` guard
          // above enforces this classification at compile time.
          messagesBeforeInInsertOrder.map((m) => ({
            chatId: createdChat.id,
            role: m.role,
            content: m.content,
            approvalState: m.approvalState,
            sourceCommitHash: m.sourceCommitHash,
            commitHash: m.commitHash,
            requestId: m.requestId,
            maxTokensUsed: m.maxTokensUsed,
            model: m.model,
            inferenceSource: m.inferenceSource,
            aiMessagesJson: m.aiMessagesJson,
            // Don't carry over the free-agent quota flag. The copied
            // messages represent already-completed turns; preserving the
            // flag would make getFreeAgentQuotaStatus (which counts every
            // row globally) double-count those past requests and could
            // exhaust a non-Pro user's quota without any new model call.
            usingFreeAgentModeQuota: false,
            isCompactionSummary: m.isCompactionSummary,
            createdAt: m.createdAt,
          })),
        )
        .run();
    }
    return createdChat;
  });
}

/** Messages a fork copies: those before `messageId`, in insertion order. */
function messagesBeforeTarget(
  chatMessages: readonly MessageRow[],
  messageId: number,
): MessageRow[] | null {
  const targetIndex = chatMessages.findIndex((m) => m.id === messageId);
  if (targetIndex === -1) return null;
  return chatMessages
    .slice(0, targetIndex)
    .filter(
      (message) => !(message.isCompactionSummary && message.id > messageId),
    );
}

/**
 * Finishes a restore-to-message whose code was restored but which stopped
 * (Dyad restarted, or the chat step failed) before it reported its fork:
 * finds the fork the restore created, by its operation id, or creates it
 * now from the messages before the restored one, anchored at the commit
 * the restore left on the branch. Returns the fork's id.
 */
async function finishRestoreFork({
  appId,
  fork,
  completedHead,
}: {
  appId: number;
  fork: RestoreForkRecovery;
  completedHead: string;
}): Promise<number> {
  const forkId = await appOperationCoordinator.run(
    {
      appId,
      operation: "finish-restore-to-message-fork",
      resources: [
        readAppResource("app-path"),
        "chat-content",
        "chat-membership",
      ],
    },
    async () => {
      const existing = await db.query.chats.findFirst({
        columns: { id: true },
        where: eq(chats.restoreOperationId, fork.operationId),
      });
      if (existing) return existing.id;
      const sourceChat = await db.query.chats.findFirst({
        where: eq(chats.id, fork.chatId),
      });
      if (!sourceChat || sourceChat.appId !== appId) {
        throw new DyadError(
          "The chat this restore forked from no longer exists.",
          DyadErrorKind.NotFound,
        );
      }
      const chatMessages = await db.query.messages.findMany({
        where: eq(messages.chatId, fork.chatId),
        orderBy: (messages, { asc }) => [asc(messages.id)],
      });
      const messagesBefore = messagesBeforeTarget(chatMessages, fork.messageId);
      if (!messagesBefore) {
        throw new DyadError(
          "The message this restore forked from no longer exists.",
          DyadErrorKind.NotFound,
        );
      }
      const created = insertForkedChat({
        appId,
        sourceChat,
        messagesBefore,
        initialCommitHash: completedHead,
        restoreOperationId: fork.operationId,
      });
      logger.info(
        `Created fork ${created.id} of chat ${fork.chatId} for interrupted restore ${fork.operationId}`,
      );
      queryInvalidationBus.publish([{ family: "chats" }]);
      return created.id;
    },
  );
  // Also for a fork that already existed: the run that made it may have
  // stopped before starting its worktree. Creating one does nothing once
  // the fork has a worktree.
  if (fork.isolatedBranch) {
    startRestoredForkWorkspace({
      appId,
      chatId: forkId,
      branch: fork.isolatedBranch,
      commit: completedHead,
    });
  }
  return forkId;
}

/**
 * Gives a fork of an isolated chat's restore its worktree at the restore's
 * commit, in the background: the restore does not wait for the checkout.
 * Must run outside the restore's claims (creating a worktree takes its own).
 */
function startRestoredForkWorkspace(input: {
  appId: number;
  chatId: number;
  branch: string;
  commit: string;
}): void {
  void chatWorkspaceService
    .createWorkspaceForRestoredFork(input)
    .catch((error) =>
      logger.warn(
        `Could not create the worktree of restored fork ${input.chatId}`,
        error,
      ),
    );
}

/**
 * The first line of the prompt each response answered (the user message
 * just before it), for responses whose messages still exist.
 */
async function readTurnPrompts(
  chatId: number,
  turnIds: readonly number[],
): Promise<string[]> {
  const prompts: string[] = [];
  for (const turnId of turnIds) {
    const prompt = await db.query.messages.findFirst({
      columns: { content: true },
      where: and(
        eq(messages.chatId, chatId),
        eq(messages.role, "user"),
        lt(messages.id, turnId),
      ),
      orderBy: desc(messages.id),
    });
    const line = prompt?.content
      .replace(/<dyad-attachment\s+[^>]*><\/dyad-attachment>/g, "")
      .trim()
      .split("\n")[0]
      .trim();
    if (line) prompts.push(line.length > 80 ? `${line.slice(0, 79)}…` : line);
  }
  return prompts;
}

async function getRestoreToMessageEligibility({
  appId,
  chatId,
  messageId,
  targetBranchName,
}: {
  appId: number;
  chatId: number;
  messageId: number;
  targetBranchName?: string;
}): Promise<RestoreToMessageEligibility> {
  const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
  if (!app) throw new DyadError("App not found", DyadErrorKind.NotFound);
  const chat = await db.query.chats.findFirst({
    columns: { appId: true },
    where: eq(chats.id, chatId),
  });
  if (!chat) throw new DyadError("Chat not found", DyadErrorKind.NotFound);
  if (chat.appId !== appId) {
    throw new DyadError(
      "Chat does not belong to this app",
      DyadErrorKind.Validation,
    );
  }
  const chatMessages = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      chatTurnIntentId: messages.chatTurnIntentId,
      commitHash: messages.commitHash,
      sourceCommitHash: messages.sourceCommitHash,
    })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .orderBy(messages.id);
  const targetIndex = chatMessages.findIndex((m) => m.id === messageId);
  if (targetIndex === -1) {
    throw new DyadError("Message not found", DyadErrorKind.NotFound);
  }
  if (isWorkspaceRepairPrompt(getTurnPrompt(chatMessages, targetIndex))) {
    return { kind: "unavailable", reason: WORKSPACE_REPAIR_HISTORY_REASON };
  }
  const appPath = getDyadAppPath(app.path);
  if (!fs.existsSync(appPath)) {
    return { kind: "unavailable", reason: "The app's folder is missing." };
  }
  const resolution = await resolveRestoreToMessageTarget({
    appPath,
    chatId,
    chatMessages,
    targetIndex,
    targetBranchName,
  });
  if (resolution.kind !== "isolated") return resolution;
  const { plan } = resolution;
  const dirty = await getGitUncommittedFilesWithStatus({ path: appPath });
  if (dirty.length > 0) {
    return { kind: "unavailable", reason: mainFolderDirtyReason(dirty) };
  }
  let database: "restored" | "code-only" | null = null;
  if (app.neonProjectId && app.neonDevelopmentBranchId) {
    // Restored exactly when `revertCodebaseToVersion` finds a snapshot for
    // the version: a rebuilt version never existed on the branch.
    const snapshot =
      plan.target.kind === "version"
        ? await db.query.versions.findFirst({
            columns: { neonDbTimestamp: true },
            where: and(
              eq(versions.appId, appId),
              eq(versions.commitHash, plan.target.commit),
            ),
          })
        : undefined;
    database = snapshot?.neonDbTimestamp ? "restored" : "code-only";
  }
  return {
    kind: "isolated",
    key: plan.key,
    keptTurnCount: plan.keptTurnCount,
    keptPrompts: await readTurnPrompts(plan.sourceChatId, plan.keptTurnIds),
    droppedTurnCount: plan.droppedTurnCount,
    laterCommitCount: plan.laterCommitCount,
    laterOtherCommitCount: plan.laterOtherCommitCount,
    rebuilt: plan.target.kind === "rebuilt",
    database,
  };
}

export function registerVersionHandlers() {
  createTypedHandler(versionContracts.listVersions, async (_, params) => {
    const { appId, ref } = params;
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      // The app might have just been deleted, so we return an empty array.
      return [];
    }

    const appPath = getDyadAppPath(app.path);

    // Just return an empty array if the app is not a git repo.
    if (!fs.existsSync(path.join(appPath, ".git"))) {
      return [];
    }

    const commits = await gitLog({
      path: appPath,
      depth: 100_000, // KEEP UP TO DATE WITH ChatHeader.tsx
      ref,
    });

    // Get all stored version metadata for this app to match with commits.
    const appVersionMetadata = await db.query.versions.findMany({
      where: eq(versions.appId, appId),
    });

    // Create a map of commitHash -> version metadata for quick lookup.
    const metadataMap = new Map<
      string,
      {
        neonDbTimestamp: string | null;
        isFavorite: boolean;
        note: string | null;
      }
    >();
    for (const metadata of appVersionMetadata) {
      metadataMap.set(metadata.commitHash, {
        neonDbTimestamp: metadata.neonDbTimestamp,
        isFavorite: metadata.isFavorite,
        note: metadata.note,
      });
    }

    // Versions from chat worktrees say which worktree (and chat) added them.
    const origins = new Map(
      commits.map((commit: GitCommit) => [
        commit.oid,
        parseDyadCommitTrailers(commit.commit.message),
      ]),
    );
    const chatIds = [
      ...new Set(
        [...origins.values()]
          .filter((origin) => origin.workspaceBranch !== null)
          .map((origin) => origin.chatId)
          .filter((chatId): chatId is number => chatId !== null),
      ),
    ];
    const chatTitles = new Map(
      chatIds.length > 0
        ? (
            await db
              .select({ id: chats.id, title: chats.title })
              .from(chats)
              .where(and(eq(chats.appId, appId), inArray(chats.id, chatIds)))
          ).map((chat) => [chat.id, chat.title])
        : [],
    );

    return commits.map((commit: GitCommit) => {
      const metadata = metadataMap.get(commit.oid);
      const origin = origins.get(commit.oid)!;
      return {
        oid: commit.oid,
        message: commit.commit.message,
        timestamp: commit.commit.author.timestamp,
        dbTimestamp: metadata?.neonDbTimestamp,
        isFavorite: metadata?.isFavorite ?? false,
        note: metadata?.note ?? null,
        workspace: origin.workspaceBranch
          ? {
              branch: origin.workspaceBranch,
              chatId: origin.chatId,
              chatTitle:
                origin.chatId !== null
                  ? (chatTitles.get(origin.chatId) ?? null)
                  : null,
            }
          : null,
        turnMessageIds: origin.turnMessageIds,
      };
    });
  });

  createTypedHandler(
    versionContracts.getRestoreToMessageEligibility,
    (_, params) => getRestoreToMessageEligibility(params),
  );

  createTypedHandler(versionContracts.setVersionFavorite, async (_, params) => {
    const { appId, versionId, isFavorite } = params;
    return upsertVersionMetadata({ appId, versionId, isFavorite });
  });

  createTypedHandler(versionContracts.setVersionNote, async (_, params) => {
    const { appId, versionId, note } = params;
    return upsertVersionMetadata({ appId, versionId, note });
  });

  createTypedHandler(versionContracts.getCurrentBranch, async (_, params) => {
    const { appId } = params;
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(app.path);

    await assertAppGitRepository(appPath);

    try {
      const currentBranch = await gitCurrentBranch({ path: appPath });

      return {
        branch: currentBranch || "<no-branch>",
      };
    } catch (error: any) {
      logger.error(`Error getting current branch for app ${appId}:`, error);
      throw new DyadError(
        `Failed to get current branch: ${error.message}`,
        DyadErrorKind.External,
      );
    }
  });

  createTypedHandler(versionContracts.getVersionChanges, async (_, params) => {
    const { appId, versionId } = params;
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(app.path);

    await assertAppGitRepository(appPath);

    try {
      const changedFiles = await getChangedFilesForCommit({
        path: appPath,
        commitHash: versionId,
      });

      const loadFileChange = async (file: (typeof changedFiles)[number]) => {
        const newContent =
          file.type === "deleted"
            ? ""
            : ((await getFileAtCommit({
                path: appPath,
                filePath: file.path,
                commitHash: versionId,
              })) ?? "");
        const oldContent =
          file.type === "added"
            ? ""
            : ((await getOldFileContent({
                path: appPath,
                filePath: file.path,
                commitHash: versionId,
              })) ?? "");
        return {
          path: file.path,
          type: file.type,
          oldContent: sanitizeDiffContent(oldContent),
          newContent: sanitizeDiffContent(newContent),
        };
      };

      // Each file may spawn up to two git child processes (native git). Bound
      // the concurrency so commits touching many files (e.g. an initial commit
      // of a generated app) don't exhaust file descriptors.
      const CONCURRENCY = 10;
      const results: Awaited<ReturnType<typeof loadFileChange>>[] = [];
      for (let i = 0; i < changedFiles.length; i += CONCURRENCY) {
        const batch = changedFiles.slice(i, i + CONCURRENCY);
        results.push(...(await Promise.all(batch.map(loadFileChange))));
      }
      return results;
    } catch (error: any) {
      // Preserve the original error kind for DyadErrors thrown by inner
      // functions; only wrap unexpected (non-Dyad) failures as External.
      if (error instanceof DyadError) {
        throw error;
      }
      logger.error(
        `Error getting version changes for app ${appId} version ${versionId}:`,
        error,
      );
      throw new DyadError(
        `Failed to get version changes: ${error.message}`,
        DyadErrorKind.External,
      );
    }
  });

  const revertVersionHandler = async (
    _: Electron.IpcMainInvokeEvent,
    params: RevertVersionParams,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) => {
    const {
      appId,
      previousVersionId,
      expectedHeadOid,
      currentChatMessageId,
      targetBranchName,
    } = params;
    let supabaseRedeploy = null as SupabaseRedeployTarget | null;
    let neonBackupCleanup = null as RestoreBackupCleanup | null;
    // A recording holds repository, provider and runtime-config for its whole
    // session, so this would queue invisibly behind it for up to the 30-minute
    // cap. It is also rewriting the tree the recording is capturing against.
    let result: ReturnType<typeof versionCommandResult>;
    try {
      result = await appOperationCoordinator.run(
        {
          appId,
          operation: "revert-version",
          resources: [
            readAppResource("app-path"),
            "chat-content",
            "provider",
            "supabase-functions",
            "repository",
            "runtime-config",
          ],
          refuseWhenRecording: "undo to a previous version",
        },
        async () => {
          const app = await db.query.apps.findFirst({
            where: eq(apps.id, appId),
          });

          if (!app) {
            throw new DyadError("App not found", DyadErrorKind.NotFound);
          }

          const appPath = getDyadAppPath(app.path);

          if (currentChatMessageId) {
            await assertCanUndoChatTurn(
              currentChatMessageId.chatId,
              currentChatMessageId.messageId,
            );
            // Worktree turns are undone inside the workspace. A renderer that
            // hasn't loaded it yet must not roll back the app's branch.
            if (getWorkspaceForChat(currentChatMessageId.chatId)) {
              throw new DyadError(
                "This chat just started working in its own worktree, so its changes are undone there. Try Undo again once the chat shows its worktree.",
                DyadErrorKind.Conflict,
              );
            }
          }

          if (expectedHeadOid) {
            const currentHeadOid = await getCurrentCommitHash({
              path: appPath,
              ref: targetBranchName ?? "HEAD",
            });
            if (currentHeadOid !== expectedHeadOid) {
              throw new DyadError(
                "The app's history changed since you confirmed. Please retry the undo.",
                DyadErrorKind.Conflict,
              );
            }
          }

          let preserveDirtyTree = false;
          if (currentChatMessageId) {
            const targetChat = await db.query.chats.findFirst({
              columns: { appId: true },
              where: eq(chats.id, currentChatMessageId.chatId),
            });
            preserveDirtyTree =
              targetChat?.appId === appId &&
              (await getStoredTurnOutcomeForMessage({
                chatId: currentChatMessageId.chatId,
                messageId: currentChatMessageId.messageId,
              })) === "cancelled";
          }

          const revertResult = await revertCodebaseToVersion({
            appId,
            app,
            appPath,
            previousVersionId,
            targetBranchName,
            preserveDirtyTree,
            onRestoreProgress,
            onNeonBackupCleanupNeeded: (cleanup) => {
              neonBackupCleanup = cleanup;
            },
            onSupabaseRedeployNeeded: (target) => {
              supabaseRedeploy = target;
            },
          });
          let { successMessage, warningMessage, restoreCompletion } =
            revertResult;
          if (revertResult.preservedInterruptedChanges) {
            successMessage = `${successMessage} ${INTERRUPTED_CHECKPOINT_NOTICE}`;
            if (warningMessage) {
              warningMessage = appendWarning(
                warningMessage,
                INTERRUPTED_CHECKPOINT_NOTICE,
              );
            }
          }

          let affectedChatId: number | null = null;

          // Delete messages based on currentChatMessageId if provided, otherwise use commit hash lookup
          if (currentChatMessageId) {
            // Delete all messages including and after the specified message
            const { chatId, messageId } = currentChatMessageId;
            affectedChatId = chatId;

            const messagesToDelete = await db.query.messages.findMany({
              where: and(
                eq(messages.chatId, chatId),
                gte(messages.id, messageId),
              ),
              orderBy: desc(messages.id),
            });

            logger.log(
              `Deleting ${messagesToDelete.length} messages (id >= ${messageId}) from chat ${chatId}`,
            );

            if (messagesToDelete.length > 0) {
              await db
                .delete(messages)
                .where(
                  and(eq(messages.chatId, chatId), gte(messages.id, messageId)),
                );
            }
          } else {
            // Find the chat and message associated with the commit hash
            const messageWithCommit = await db.query.messages.findFirst({
              where: eq(messages.commitHash, previousVersionId),
              with: {
                chat: true,
              },
            });

            // If we found a message with this commit hash, delete all subsequent messages (but keep this message)
            if (messageWithCommit) {
              const chatId = messageWithCommit.chatId;
              affectedChatId = chatId;

              // Find all messages in this chat with IDs > the one with our commit hash
              const messagesToDelete = await db.query.messages.findMany({
                where: and(
                  eq(messages.chatId, chatId),
                  gt(messages.id, messageWithCommit.id),
                ),
                orderBy: desc(messages.id),
              });

              logger.log(
                `Deleting ${messagesToDelete.length} messages after commit ${previousVersionId} from chat ${chatId}`,
              );

              // Delete the messages
              if (messagesToDelete.length > 0) {
                await db
                  .delete(messages)
                  .where(
                    and(
                      eq(messages.chatId, chatId),
                      gt(messages.id, messageWithCommit.id),
                    ),
                  );
              }
            }
          }

          // Undo has now reconciled this chat's visible history with the restored
          // tree. Start its next turn with that history in a fresh CLI session;
          // other chats remain interrupted because their history was not pruned.
          if (affectedChatId !== null) {
            await db
              .update(chats)
              .set({ claudeSessionId: null, claudeSessionState: null })
              .where(
                and(
                  eq(chats.id, affectedChatId),
                  eq(chats.appId, appId),
                  eq(chats.executionBackend, "claude-code"),
                ),
              );
          }

          onRestoreProgress?.({
            ...restoreCompletion,
            nextStep: "completed",
          });
          return versionCommandResult({
            notification: warningMessage
              ? { kind: "warning", message: warningMessage }
              : { kind: "success", message: successMessage },
            runtimeAction: versionRuntimeAction(app, true),
            affectedChatId,
          });
        },
      );
    } catch (error) {
      // The tree may already be restored; keep functions in sync with it.
      await redeploySupabaseFunctionsAfterRevert(appId, supabaseRedeploy);
      throw error;
    } finally {
      scheduleNeonBackupCleanup(appId, neonBackupCleanup);
    }
    return withRedeployWarning(
      result,
      await redeploySupabaseFunctionsAfterRevert(appId, supabaseRedeploy),
    );
  };
  versionPreviewHandlerBridge.revertVersion = (params, onRestoreProgress) =>
    revertVersionHandler(
      undefined as unknown as Electron.IpcMainInvokeEvent,
      params,
      onRestoreProgress,
    );

  const restoreToMessageHandler = async (
    event: Electron.IpcMainInvokeEvent,
    params: RestoreToMessageParams,
    onRestoreProgress?: (progress: RestoreRecovery) => void,
  ) => {
    const {
      appId,
      chatId,
      messageId,
      restoreCodebase = true,
      targetBranchName,
      expectedIsolatedTarget,
      operationId,
    } = params;
    // Carries what a resumed restore needs to find or create its fork.
    const forkRecovery = (
      isolatedBranch: string | null,
    ): RestoreForkRecovery | undefined =>
      operationId
        ? { operationId, chatId, messageId, isolatedBranch }
        : undefined;
    // An isolated restore's fork gets its worktree once the claims are
    // released.
    let forkWorkspace = null as {
      chatId: number;
      branch: string;
      commit: string;
    } | null;

    // Phase 1: validate the request and resolve the restore target under the
    // app lock WITHOUT cancelling any streams. Chat/message deletion endpoints
    // take this same lock, so the snapshot we validate against stays
    // consistent, and bailing out here for an invalid request never aborts
    // unrelated in-flight generations for a restore that cannot succeed.
    const prepared = await appOperationCoordinator.run(
      {
        appId,
        operation: "prepare-restore-to-message",
        resources: [
          readAppResource("app-path"),
          readAppResource("chat-content"),
          readAppResource("repository"),
        ],
        // Phase 1 already conflicts with the recording's repository claim.
        // Refuse as part of admission so an active or reserving session cannot
        // leave Restore spinning behind its whole-lifetime claim.
        refuseWhenRecording: "restore this version",
      },
      async () => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!app) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }
        const appPath = getDyadAppPath(app.path);
        if (restoreCodebase) {
          // Validate the branch anchor before cancelling any streams. The same
          // check runs again during the mutation to protect against a ref change
          // in the cancellation window.
          await resolveRestoreRef({ appPath, targetBranchName });
        }

        const chat = await db.query.chats.findFirst({
          where: eq(chats.id, chatId),
          with: {
            messages: {
              orderBy: (messages, { asc }) => [asc(messages.id)],
            },
          },
        });
        if (!chat) {
          throw new DyadError("Chat not found", DyadErrorKind.NotFound);
        }
        // Defense in depth: make sure the chat actually belongs to this app so
        // a mismatched (appId, chatId) from the renderer can't create a chat
        // under the wrong app or revert to a commit from another app's repo.
        if (chat.appId !== appId) {
          throw new DyadError(
            "Chat does not belong to this app",
            DyadErrorKind.Validation,
          );
        }

        const targetIndex = chat.messages.findIndex((m) => m.id === messageId);
        if (targetIndex === -1) {
          throw new DyadError("Message not found", DyadErrorKind.NotFound);
        }
        if (
          restoreCodebase &&
          isWorkspaceRepairPrompt(getTurnPrompt(chat.messages, targetIndex))
        ) {
          throw new DyadError(
            WORKSPACE_REPAIR_HISTORY_REASON,
            DyadErrorKind.Precondition,
          );
        }

        // A turn made in an isolated worktree has its checkpoints on the
        // worktree's branch; its changes reached the app's branch in a
        // squash. Restoring such a checkpoint into the app's folder would
        // publish unmerged work, so the whole app is restored to just before
        // the squash instead (see `resolveRestoreToMessageTarget`).
        let isolated: IsolatedRestorePlan | null = null;
        if (restoreCodebase) {
          const resolution = await resolveRestoreToMessageTarget({
            appPath,
            chatId,
            chatMessages: chat.messages,
            targetIndex,
            targetBranchName,
          });
          isolated = await assertIsolatedRestoreReady({
            appPath,
            resolution,
            expected: expectedIsolatedTarget,
          });
        }

        const messagesBefore = chat.messages
          .slice(0, targetIndex)
          .filter(
            (message) =>
              !(message.isCompactionSummary && message.id > messageId),
          );

        // Restoring to the very first message is allowed: "version 1" is the
        // commit that existed before the first message's changes were applied,
        // so we restore to that version and fork an empty chat (no prior
        // messages to copy). The empty chat starts from the restored version.

        const targetCommitHash = resolveTargetCommitHash({
          chatMessages: chat.messages,
          targetIndex,
          initialCommitHash: chat.initialCommitHash,
        });

        if (restoreCodebase && !isolated) {
          if (!targetCommitHash) {
            // No version could be determined, so we don't create a new chat.
            // Omit `newChatId` so the renderer stays on the current chat instead
            // of "navigating" to the same one (which would look like a no-op).
            return {
              status: "warn" as const,
              warningMessage:
                "Could not determine a version to restore to for this message.",
            };
          }
          // The hash was resolved from stored DB fields, so a garbage-collected
          // or stale value would otherwise surface as an opaque git error from
          // `gitStageToRevert`. Validate it exists before cancelling any streams
          // (mirroring the `revertVersion` flow) so an invalid target returns a
          // user-friendly warning instead of aborting in-flight generations for
          // a restore that cannot proceed.
          try {
            await assertVersionExists({
              appPath,
              versionId: targetCommitHash,
            });
          } catch (error) {
            if (
              error instanceof DyadError &&
              error.kind === DyadErrorKind.NotFound
            ) {
              return {
                status: "warn" as const,
                warningMessage:
                  "Could not restore the codebase because the target version no longer exists in the repository.",
              };
            }
            throw error;
          }
          // A chat that worked in a worktree (even one since deleted) has
          // checkpoints that live only on its worktree branch, or nowhere once
          // a merged branch is gone: its work reached the app's branch as one
          // squash. Restoring the app's branch to one of those commits would
          // drop other chats' merged work.
          // A commit on no branch at all is only a worktree checkpoint when
          // the chat's work reached the app as a squash; otherwise its
          // history was rewritten (a rebase) and restoring works as before.
          // Only the branch being restored decides whether the commit is in
          // the app's history: a checkpoint some other branch also reaches
          // (one a user branched off a worktree) is still not on this one.
          const restoreRef = targetBranchName ?? "HEAD";
          const onRestoreRef = await isAncestorCommit({
            path: appPath,
            ancestor: targetCommitHash,
            descendant: restoreRef,
          });
          let onlyInWorktrees = false;
          if (!onRestoreRef) {
            const branches = await listBranchesContaining({
              path: appPath,
              commit: targetCommitHash,
            });
            onlyInWorktrees =
              branches.length > 0
                ? branches.every((branch) =>
                    branch.startsWith(WORKTREE_BRANCH_PREFIX),
                  ) ||
                  (await isWorktreeCheckpoint({
                    appPath,
                    commit: targetCommitHash,
                  }))
                : await hasIntegratedSquash({
                    appPath,
                    chatId,
                    ref: restoreRef,
                  });
          }
          if (onlyInWorktrees) {
            return {
              status: "warn" as const,
              warningMessage:
                "This message's version only exists in a chat's worktree, not in the app's history, so the app can't be restored to it. Restore a version from the Version history instead.",
            };
          }
        }

        return {
          status: "ready" as const,
          app,
          appPath,
          chat,
          messagesBefore,
          targetCommitHash,
          isolated,
        };
      },
    );

    // A validated request that cannot proceed returns a warning without ever
    // cancelling streams (see phase 1 above).
    if (prepared.status === "warn") {
      return versionCommandResult({
        repositoryOutcome: "unchanged",
        notification: {
          kind: "warning",
          message: prepared.warningMessage,
        },
      });
    }
    // Phase 1.5: a version rebuilt from part of a squash never existed on
    // the branch, so it gets the same checks a worktree's work gets before
    // it merges, still before anything is cancelled. Its commit stays
    // reachable until the restore is over, and is released on every exit.
    let rebuiltVersion: Awaited<
      ReturnType<typeof createRebuiltVersion>
    > | null = null;
    if (prepared.isolated?.target.kind === "rebuilt") {
      rebuiltVersion = await createRebuiltVersion({
        appPath: prepared.appPath,
        plan: prepared.isolated,
        name: `chat-${chatId}-message-${messageId}-${operationId ?? Date.now()}`,
      });
      try {
        await assertRebuiltVersionPasses({
          appPath: prepared.appPath,
          commit: rebuiltVersion.commit,
          baselineCommit: prepared.isolated.parent,
        });
      } catch (error) {
        await rebuiltVersion.release();
        throw error;
      }
    }

    // Install the stream admission block that keeps new turns out while we
    // cancel and mutate. Only the codebase-restoring path mutates git/the
    // filesystem, so it needs an app-wide block to keep new turns in any chat
    // from writing into the tree mid-revert. The fork-only path just inserts a
    // new chat via an atomic DB transaction; blocking every chat in the app
    // would be unnecessarily aggressive, so scope its block to the source
    // chat.
    let releaseActorAdmissionBlock: (() => void) | undefined;
    try {
      releaseActorAdmissionBlock = restoreCodebase
        ? await beginAppChatActorMutation(appId)
        : undefined;
    } catch (error) {
      await rebuiltVersion?.release();
      throw error;
    }
    let releaseStreamAdmissionBlock: (() => void) | undefined;
    let releaseRecordingBlock: (() => void) | undefined;
    let supabaseRedeploy = null as SupabaseRedeployTarget | null;
    let neonBackupCleanup = null as RestoreBackupCleanup | null;
    let restoreResult: ReturnType<typeof versionCommandResult> | undefined;
    let restoreFailure: { error: unknown } | undefined;

    // Wrap phases 2 and 3 in a single try/finally so the admission block is
    // always released, even if `withLock` were to throw synchronously before
    // returning its promise (which would skip a `.finally()` attached to that
    // promise). Leaking the block would permanently stall new streams for the
    // app/chat until the process restarts.
    try {
      // Taken BEFORE phase 2 cancels anything. Phase 1's atomic admission
      // refuses a recording that already exists, but it releases before this
      // cancellation window. A recording starting there used to be caught only
      // after the user's in-flight generations were already gone, so they lost
      // the generation and got the refusal. Holding the app first means the
      // refusal costs nothing.
      releaseRecordingBlock =
        blockRecordingStart(appId, "restore a version") ?? undefined;
      if (!releaseRecordingBlock) {
        throw new DyadError(
          "Stop the recording session before you restore this version — it's holding this app while it records.",
          DyadErrorKind.Precondition,
        );
      }

      releaseStreamAdmissionBlock = restoreCodebase
        ? blockNewStreamsForApp(appId)
        : blockNewStreamsForChat(chatId);
      // Phase 2: cancel in-flight streams for this app OUTSIDE the lock. The
      // actor drain first closes the pre-transport `admitting` window, then
      // the transport cancellation helper aborts legacy/renderer-owned
      // streams and awaits their handler unwinding. Those handlers can take
      // the same app lock for their own writes (e.g. the copy_file tool).
      // Awaiting completion while holding the app lock would deadlock, so
      // cancellation must run before we re-acquire it.
      const didCancelActor =
        restoreCodebase &&
        (await waitForAppChatActorsIdle(appId, {
          cancelActive: true,
          cancellationCause: "version-restored",
        }));
      const didCancelTransport = restoreCodebase
        ? await cancelActiveStreamsForApp(
            appId,
            event.sender,
            "version-restored",
          )
        : false;
      const preservedByActiveCancellation =
        didCancelActor || didCancelTransport;

      // No recording recheck here: the block taken above is what rules one out
      // for the rest of this operation, and it was taken while a refusal was
      // still free. A recheck at this point would be reporting a race that can
      // no longer happen — after the cost it exists to avoid.

      // Phase 3: perform the codebase revert and create the forked chat under
      // the lock. Holding it across the whole mutation serializes the revert
      // against other version/deletion operations. The stream admission block
      // above also prevents new turns from entering through file tools that do
      // not take this lock. `gitStageToRevert` additionally refuses to run —
      // or commits a recoverable checkpoint when preserving an interrupted
      // turn — if the work tree is dirty, so a stray write can't be silently
      // clobbered.
      restoreResult = await appOperationCoordinator.run(
        {
          appId,
          operation: "restore-to-message",
          resources: restoreCodebase
            ? [
                readAppResource("app-path"),
                "chat-content",
                "chat-membership",
                "provider",
                "supabase-functions",
                "repository",
                "runtime-config",
              ]
            : [
                readAppResource("app-path"),
                "chat-content",
                "chat-membership",
                readAppResource("repository"),
              ],
        },
        async () => {
          const latestApp = await db.query.apps.findFirst({
            where: eq(apps.id, appId),
          });
          if (!latestApp) {
            throw new DyadError("App not found", DyadErrorKind.NotFound);
          }
          // The app directory can be renamed while phase 2 awaits stream
          // cancellation without holding the app lock. Re-resolve it from the
          // row fetched after reacquiring the lock so every phase-3 filesystem
          // operation targets the current directory.
          const latestAppPath = getDyadAppPath(latestApp.path);

          const latestChat = await db.query.chats.findFirst({
            where: eq(chats.id, chatId),
            with: {
              messages: {
                orderBy: (messages, { asc }) => [asc(messages.id)],
              },
            },
          });
          if (!latestChat) {
            throw new DyadError("Chat not found", DyadErrorKind.NotFound);
          }
          if (latestChat.appId !== appId) {
            throw new DyadError(
              "Chat does not belong to this app",
              DyadErrorKind.Validation,
            );
          }

          const latestTargetIndex = latestChat.messages.findIndex(
            (m) => m.id === messageId,
          );
          if (latestTargetIndex === -1) {
            throw new DyadError("Message not found", DyadErrorKind.NotFound);
          }

          // Resolve the isolated target again under the repository claim: an
          // integration (or any commit) may have moved the branch while
          // streams were cancelled, and the user confirmed the old impact.
          let latestIsolated: IsolatedRestorePlan | null = null;
          if (prepared.isolated) {
            latestIsolated = await assertIsolatedRestoreReady({
              appPath: latestAppPath,
              resolution: await resolveRestoreToMessageTarget({
                appPath: latestAppPath,
                chatId,
                chatMessages: latestChat.messages,
                targetIndex: latestTargetIndex,
                targetBranchName,
              }),
              expected: prepared.isolated.key,
            });
            if (!latestIsolated) throw staleIsolatedRestoreError();
          }
          const fork = forkRecovery(latestIsolated?.branch ?? null);
          const reportProgress = (progress: RestoreRecovery) =>
            onRestoreProgress?.(fork ? { ...progress, fork } : progress);

          const latestTargetTurnOutcome = await getRestoreTargetTurnOutcome({
            chatMessages: latestChat.messages,
            targetIndex: latestTargetIndex,
          });
          // Cancelling a writer in a worktree says nothing about uncommitted
          // files in the app's folder: they are the user's, so an isolated
          // restore never commits them (it refuses instead).
          const preserveDirtyTree =
            !latestIsolated &&
            (preservedByActiveCancellation ||
              latestTargetTurnOutcome === "cancelled");
          logger.info(
            `Restore-to-message dirty-tree preservation for app ${appId}: ${
              latestIsolated
                ? "none (isolated restore)"
                : preservedByActiveCancellation
                  ? "active-cancel"
                  : latestTargetTurnOutcome === "cancelled"
                    ? "durable-cancelled-turn"
                    : "none"
            }`,
          );

          const latestMessagesBefore =
            messagesBeforeTarget(latestChat.messages, messageId) ?? [];

          const latestTargetCommitHash = latestIsolated
            ? latestIsolated.target.kind === "version"
              ? latestIsolated.target.commit
              : (rebuiltVersion?.commit ?? null)
            : resolveTargetCommitHash({
                chatMessages: latestChat.messages,
                targetIndex: latestTargetIndex,
                initialCommitHash: latestChat.initialCommitHash,
              });

          if (restoreCodebase && !latestTargetCommitHash) {
            return versionCommandResult({
              repositoryOutcome: "unchanged",
              notification: {
                kind: "warning",
                message: appendInterruptedGenerationWarning(
                  "Could not determine a version to restore to for this message.",
                  preservedByActiveCancellation,
                ),
              },
            });
          }
          if (restoreCodebase && latestTargetCommitHash) {
            try {
              await assertVersionExists({
                appPath: latestAppPath,
                versionId: latestTargetCommitHash,
              });
            } catch (error) {
              if (
                error instanceof DyadError &&
                error.kind === DyadErrorKind.NotFound
              ) {
                return versionCommandResult({
                  repositoryOutcome: "unchanged",
                  notification: {
                    kind: "warning",
                    message: appendInterruptedGenerationWarning(
                      "Could not restore the codebase because the target version no longer exists in the repository.",
                      preservedByActiveCancellation,
                    ),
                  },
                });
              }
              throw error;
            }
          }

          // When the user chose to also restore the codebase, we need a concrete
          // version to revert to. Revert the codebase first: if this throws (e.g.
          // a Git or Neon error), we bail out before touching the database so we
          // don't leave an orphaned, partially-created chat behind. A
          // `warningMessage` still means the codebase was reverted (only a
          // secondary step failed), so we go on to create the new chat in that
          // case. When the user only forks the chat, we skip the revert entirely.
          let successMessage = "Forked the chat into a new chat.";
          let warningMessage = "";

          let restoreCompletion:
            | (Extract<
                RestoreRecovery,
                { repositoryOutcome: "target-applied" }
              > & { nextStep: "chat-mutation" })
            | undefined;
          if (restoreCodebase && latestTargetCommitHash) {
            const result = await revertCodebaseToVersion({
              appId,
              app: latestApp,
              appPath: latestAppPath,
              previousVersionId: latestTargetCommitHash,
              targetBranchName,
              preserveDirtyTree,
              revertMessage: latestIsolated
                ? isolatedRevertMessage(latestIsolated)
                : undefined,
              onRestoreProgress: reportProgress,
              onNeonBackupCleanupNeeded: (cleanup) => {
                neonBackupCleanup = cleanup;
              },
              onSupabaseRedeployNeeded: (target) => {
                supabaseRedeploy = target;
              },
            });
            successMessage = latestIsolated
              ? `${result.successMessage}.${isolatedRestoreSummary(latestIsolated)}`
              : result.successMessage;
            warningMessage = result.warningMessage;
            if (result.preservedInterruptedChanges) {
              successMessage = `${successMessage} ${INTERRUPTED_CHECKPOINT_NOTICE}`;
              if (warningMessage) {
                warningMessage = appendWarning(
                  warningMessage,
                  INTERRUPTED_CHECKPOINT_NOTICE,
                );
              }
            }
            restoreCompletion = result.restoreCompletion;
            if (
              latestIsolated &&
              restoreCompletion &&
              pauseMergesSupersededByRestore(latestIsolated, [
                chatId,
                latestIsolated.sourceChatId,
              ]) > 0
            ) {
              successMessage = `${successMessage} ${PAUSED_SUPERSEDED_MERGES_NOTICE}`;
              // A warning replaces the success message, so it carries the
              // notice too: the paused work needs the user's Retry.
              if (warningMessage) {
                warningMessage = appendWarning(
                  warningMessage,
                  PAUSED_SUPERSEDED_MERGES_NOTICE,
                );
              }
            }
          }

          // Anchor the forked chat to the version it actually starts from. When we
          // restored the codebase, that's the target version; for an isolated
          // chat it is the commit actually on the branch (the revert, or the
          // tip when the files already matched), which its worktree starts
          // from. When we only forked the chat (codebase left untouched), the
          // new chat starts from the live branch's current commit, so use that
          // instead of the historical target. If the Version pane has a
          // detached historical preview checked out, `targetBranchName` points
          // at the branch the pane will restore on close; anchoring to that
          // branch avoids leaving the fork attached to an abandoned preview
          // commit.
          const forkInitialCommitHash = restoreCodebase
            ? latestIsolated && restoreCompletion
              ? restoreCompletion.completedHead
              : latestTargetCommitHash
            : await (async () => {
                const currentBranch = await gitCurrentBranch({
                  path: latestAppPath,
                }).catch(() => null);
                const forkRef = currentBranch || targetBranchName || "HEAD";
                return getCurrentCommitHash({
                  path: latestAppPath,
                  ref: forkRef,
                });
              })().catch(
                () => latestChat.initialCommitHash ?? latestTargetCommitHash,
              );

          if (!restoreCodebase) {
            reportProgress({
              repositoryOutcome: "unchanged",
              nextStep: "chat-mutation",
            });
          }
          const newChat = insertForkedChat({
            appId,
            sourceChat: latestChat,
            messagesBefore: latestMessagesBefore,
            initialCommitHash: forkInitialCommitHash,
            restoreOperationId: operationId ?? null,
          });
          if (latestIsolated && restoreCompletion) {
            forkWorkspace = {
              chatId: newChat.id,
              branch: latestIsolated.branch,
              commit: restoreCompletion.completedHead,
            };
          }

          reportProgress(
            restoreCompletion
              ? { ...restoreCompletion, nextStep: "completed" }
              : {
                  repositoryOutcome: "unchanged",
                  nextStep: "completed",
                },
          );
          return versionCommandResult({
            repositoryOutcome: restoreCodebase ? "target-applied" : "unchanged",
            notification: warningMessage
              ? {
                  kind: "warning",
                  message: restoreCodebase
                    ? `Code restored, but: ${warningMessage}`
                    : warningMessage,
                }
              : { kind: "success", message: successMessage },
            runtimeAction: versionRuntimeAction(latestApp, restoreCodebase),
            createdChatId: newChat.id,
          });
        },
      );
    } catch (error) {
      restoreFailure = { error };
    } finally {
      releaseStreamAdmissionBlock?.();
      releaseActorAdmissionBlock?.();
      releaseRecordingBlock?.();
      scheduleNeonBackupCleanup(appId, neonBackupCleanup);
      // The revert commit (if any) now holds the rebuilt files.
      await rebuiltVersion?.release();
    }
    if (forkWorkspace) startRestoredForkWorkspace({ appId, ...forkWorkspace });
    // After the admission blocks are released: new turns need not wait for
    // the upload. A failure after the tree was restored still redeploys.
    if (restoreFailure) {
      await redeploySupabaseFunctionsAfterRevert(appId, supabaseRedeploy);
      throw restoreFailure.error;
    }
    return withRedeployWarning(
      restoreResult!,
      await redeploySupabaseFunctionsAfterRevert(appId, supabaseRedeploy),
      "Code restored, but: ",
    );
  };
  versionPreviewHandlerBridge.restoreToMessage = (
    params,
    sender,
    onRestoreProgress,
  ) =>
    restoreToMessageHandler(
      { sender } as unknown as Electron.IpcMainInvokeEvent,
      params,
      onRestoreProgress,
    );

  const checkoutVersionHandler = async (
    _: Electron.IpcMainInvokeEvent,
    params: CheckoutVersionParams,
  ) => {
    const { appId } = params;
    const gitRef =
      params.purpose === "preview" ? params.versionId : params.branch;
    return appOperationCoordinator.run(
      {
        appId,
        operation: `checkout-version:${params.purpose}`,
        resources: [
          readAppResource("app-path"),
          "provider",
          "supabase-functions",
          "repository",
          "runtime-config",
        ],
        refuseWhenRecording: "check out this version",
      },
      async () => {
        let warningMessage = "";
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!app) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        if (
          app.neonProjectId &&
          app.neonDevelopmentBranchId &&
          app.neonPreviewBranchId
        ) {
          if (params.purpose === "return") {
            logger.info(
              `Switching Postgres to development branch for app ${appId}`,
            );
            await switchPostgresToDevelopmentBranch({
              neonProjectId: app.neonProjectId,
              neonDevelopmentBranchId: app.neonDevelopmentBranchId,
              appPath: app.path,
            });
          } else {
            logger.info(
              `Switching Postgres to preview branch for app ${appId}`,
            );

            // Regardless of whether we have a timestamp or not, we want to disable DB push
            // while we're checking out an earlier version
            await updateDbPushEnvVar({
              appPath: app.path,
              disabled: true,
            });

            const version = await db.query.versions.findFirst({
              where: and(
                eq(versions.appId, appId),
                eq(versions.commitHash, gitRef),
              ),
            });

            if (version && version.neonDbTimestamp) {
              try {
                // SWITCH the env var for POSTGRES_URL to the preview branch
                const connectionUri = await getConnectionUri({
                  projectId: app.neonProjectId,
                  branchId: app.neonPreviewBranchId,
                });

                await restoreBranchForPreview({
                  appId,
                  dbTimestamp: version.neonDbTimestamp,
                  neonProjectId: app.neonProjectId,
                  previewBranchId: app.neonPreviewBranchId,
                  developmentBranchId: app.neonDevelopmentBranchId,
                });

                await updatePostgresUrlEnvVar({
                  appPath: app.path,
                  connectionUri,
                });
                logger.info(
                  `Switched Postgres to preview branch for app ${appId} commit ${version.commitHash} dbTimestamp=${version.neonDbTimestamp}`,
                );
              } catch (error) {
                logger.error(
                  "Error restoring Neon preview branch during checkout:",
                  getNeonErrorMessage(error),
                );
                // Do not throw: we still want to check out the code below. This
                // commonly happens when the picked version is older than Neon's
                // retention window, so the database snapshot has expired.
                warningMessage = getDatabaseRestoreWarning(error);
                // Keep the app pointed at the live development database so the
                // checked-out code still has a database to run against. This is
                // best-effort and must never block the code checkout.
                try {
                  await updatePostgresUrlEnvVar({
                    appPath: app.path,
                    connectionUri: await getConnectionUri({
                      projectId: app.neonProjectId,
                      branchId: app.neonDevelopmentBranchId,
                    }),
                  });
                } catch (fallbackError) {
                  logger.error(
                    "Failed to point Postgres at the development branch after a failed preview restore:",
                    getNeonErrorMessage(fallbackError),
                  );
                  // The fallback failed too, so we could not explicitly re-point
                  // the app at the development branch. The env file is left at its
                  // previous value, which is usually still the development branch
                  // but may be a stale preview branch from an earlier checkout.
                  // Overwrite the warning so the user knows the DB branch is
                  // uncertain.
                  warningMessage =
                    "Restored your code to this version, but the database could not be " +
                    "switched and we were unable to confirm which database branch your app " +
                    `is connected to: ${getNeonErrorMessage(fallbackError)}. Please check ` +
                    "your app's database connection before relying on its data.";
                }
              }
            }
          }
        }
        const fullAppPath = getDyadAppPath(app.path);
        await gitCheckout({
          path: fullAppPath,
          ref: gitRef,
        });
        await syncCloudSandboxSnapshotBestEffort(appId);
        return versionCommandResult({
          notification: warningMessage
            ? { kind: "warning", message: warningMessage }
            : null,
          runtimeAction: versionRuntimeAction(app, true),
        });
      },
    );
  };
  versionPreviewHandlerBridge.checkoutVersion = (params) =>
    checkoutVersionHandler(
      undefined as unknown as Electron.IpcMainInvokeEvent,
      params,
    );
}

async function switchPostgresToDevelopmentBranch({
  neonProjectId,
  neonDevelopmentBranchId,
  appPath,
}: {
  neonProjectId: string;
  neonDevelopmentBranchId: string;
  appPath: string;
}) {
  // SWITCH the env var for POSTGRES_URL to the development branch
  const connectionUri = await getConnectionUri({
    projectId: neonProjectId,
    branchId: neonDevelopmentBranchId,
  });

  await updatePostgresUrlEnvVar({
    appPath,
    connectionUri,
  });

  await updateDbPushEnvVar({
    appPath,
    disabled: false,
  });
}
