import { deleteChatJournals } from "@/ipc/services/chat_journal_cleanup";
import { chatWorkspaceService } from "@/ipc/services/chat_workspace_service";
import {
  listWorkspacesForApp,
  type ChatWorkspaceRow,
} from "@/ipc/services/chat_workspace_store";
import { initialChatExecution } from "@/ipc/utils/chat_execution_selection";
import { app, dialog } from "electron";
import { closeDatabase, db, getDatabaseFilePaths } from "../../db";
import {
  apps,
  chats,
  cloudflareAppConnections,
  coolifyAppConnections,
  versions,
} from "../../db/schema";
import { desc, eq, inArray } from "drizzle-orm";
import { createTypedHandler } from "./base";
import { appContracts } from "../types/app";
import type { AppFileSearchResult } from "../types/app";
import { miscContracts } from "../types/misc";
import { systemContracts } from "../types/system";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  getDyadAppPath,
  getDefaultDyadAppsDirectory,
  isAppLocationAccessible,
  getUserDataPath,
  getDyadAppsBaseDirectory,
  invalidateDyadAppsBaseDirectoryCache,
} from "../../paths/paths";
import { promises as fsPromises } from "node:fs";

// Import our utility modules
import {
  sanitizeAppDisplayName,
  slugifyAppFolderName,
  validateAppFolderName,
} from "../../shared/app_names";
import {
  resolveUniqueAppName,
  resolveUniqueFolderName,
} from "../utils/app_name_resolution";
import {
  AppDeletionInProgressError,
  appOperationCoordinator,
  readAppResource,
  type AppOperationDeletion,
} from "../services/app_operation_coordinator";
import { getFilesRecursively } from "../utils/file_utils";
import {
  runningApps,
  stopAppByInfo,
  setCurrentlySelectedAppId,
  startAppGarbageCollection,
} from "../utils/process_manager";
import { getEnvVar } from "../utils/read_env";
import { readSettings } from "../../main/settings";
import { addLog, addLogs } from "../../lib/log_store";
import { IS_TEST_BUILD } from "../utils/test_utils";
import {
  DYAD_SCREENSHOT_DIR_NAME,
  MAX_SCREENSHOTS_PER_APP,
  SCREENSHOT_FILENAME_REGEX,
} from "../utils/media_path_utils";
import {
  appRuntimeService,
  ensureProxyForRunningApp,
  formatCloudSandboxError,
  registerCloudSandboxSyncUpdateListener,
} from "../services/app_runtime_service";
import { getIpcAppRuntimeOutput } from "../services/app_runtime_transport";
import {
  assertNoActiveRecording,
  endRecordingForApp,
} from "../services/recording_registry";
import { forgetAppRecordedDrafts } from "../services/recorded_test_drafts";
import { beginAppTestDeletion } from "../services/test_run_queue_service";
import { getPtySessionManager } from "../utils/pty_session_manager";
import { sameInvocationRef } from "@/state_machines/invocation_ref";
import { userInputRegistry } from "@/user_input/main";
import { clearLegacyWindowSessionPersistence } from "@/window_infrastructure/main/window_session";
import { appRelaunchRequest } from "@/main/app_relaunch_request";
import { deleteTempTestUser } from "../utils/supabase_test_user";
import {
  blockSubagentAdmissionsForChat,
  settleAllSubagentsForReset,
  settleSubagentsForChatDeletion,
} from "@/pro/main/ipc/handlers/local_agent/subagents/subagent_manager";
import { deployKeyDirPath } from "@/ipc/utils/coolify_deploy_key";

/**
 * Read screenshot entries for a single app directory, filtered by filename
 * pattern and stat'd for mtime. Swallows per-file errors (races with prune).
 */
async function readScreenshotEntries(
  screenshotDir: string,
): Promise<{ name: string; mtimeMs: number }[]> {
  let entries: string[];
  try {
    entries = await fsPromises.readdir(screenshotDir);
  } catch {
    return [];
  }
  const results: { name: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!SCREENSHOT_FILENAME_REGEX.test(entry)) continue;
    try {
      const stat = await fsPromises.stat(path.join(screenshotDir, entry));
      results.push({ name: entry, mtimeMs: stat.mtimeMs });
    } catch {
      // File disappeared between readdir and stat — skip.
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

import log from "electron-log";
import { reportFsFailure } from "../utils/fs_failure_telemetry";
import {
  deploySupabaseFunction,
  getSupabaseProjectName,
} from "../../supabase_admin/supabase_management_client";
import { getSupabaseSelfHostedInstanceSummary } from "../../supabase_admin/supabase_self_hosted_store";
import { createLoggedHandler } from "./safe_handle";
import { registerTrustedIpcHandler } from "./trusted_handle";
import { getLanguageModelProviders } from "../shared/language_model_helpers";
import {
  createCloudSandboxShareLink,
  getCloudSandboxStatus,
  queueCloudSandboxSnapshotSync,
} from "../utils/cloud_sandbox_provider";
import { createFromTemplate } from "./createFromTemplate";
import { getInitialChatModeForNewChat } from "./chat_mode_resolution";
import { ensureDyadGitignored } from "./gitignoreUtils";
import {
  gitListBranches,
  gitRenameBranch,
  getCurrentCommitHash,
} from "../utils/git_utils";
import { gitService } from "../services/git_service";
import { normalizePath } from "../../../shared/normalizePath";
import { safeJoin } from "../utils/path_utils";
import { firstPromptCreationRegistry } from "../services/first_prompt_creation_service";
import {
  isServerFunction,
  isSharedServerModule,
  deployAllSupabaseFunctions,
  extractFunctionNameFromPath,
} from "@/supabase_admin/supabase_utils";
import { isSupabaseFunctionSyncSkipped } from "@/supabase_admin/supabase_function_sync_skip";
import { getVercelTeamSlug } from "../utils/vercel_utils";
import { storeDbTimestampAtCurrentVersion } from "../utils/neon_timestamp_utils";
import {
  deleteTempTestBranch,
  isTestBranchCleanupOnly,
  restoreAppFromTestBranch,
  trackedBranchId,
} from "../utils/neon_test_branch";
import type { AppSearchResult } from "@/lib/schemas";
import { searchApps } from "../utils/app_search";
import { endTestsForApp } from "./tests_handlers";
import { removeE2eTestArtifactsForApp } from "../services/e2e_test_workspace";
import { settleE2eTestCleanupsForApp } from "../services/e2e_test_cleanup_queue";
import { clearPreviewNamespacedCookies } from "../services/preview_storage";

import {
  getRgExecutablePath,
  MAX_FILE_SEARCH_SIZE,
  RIPGREP_EXCLUDED_GLOBS,
} from "../utils/ripgrep_utils";
import { copyPluginAssignments } from "../utils/mcp_app_configs";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { detectFrameworkType } from "../utils/framework_utils";
import { readAppFileForEditor } from "../utils/bounded_text_file";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import { entityDisposalBus } from "@/window_infrastructure/main/entity_disposal_bus";
import { appRunActorService } from "../services/app_run_actor_service";
import { githubOpsActorService } from "../services/github_ops_actor_service";
import {
  imageGenerationActorService,
  type ImageGenerationDeletionFence,
} from "../services/image_generation_actor_service";
import { imageGenerationService } from "../services/image_generation_service";
import { coolifyDeployRegistry } from "@/coolify_deploy/controller";
import { githubOpsService } from "../services/github_ops_service";
import { versionPreviewActorService } from "../services/version_preview_actor_service";
import { appDeletionQueue } from "../services/app_deletion_queue";
import { versionPreviewService } from "../services/version_preview_service";
import { safeGithubOpsErrorMessage } from "../services/github_ops_safe_error";
import {
  beginChatActorDeletion,
  settleChatActorsForDeletion,
  waitForChatActorIdle,
} from "@/ipc/services/chat_actor_deletion_service";
import { blockNewStreamsForApp } from "./chat_stream_handlers";
import { beginAppChatDeletion } from "@/ipc/services/app_chat_creation_fence";
const logger = log.scope("app_handlers");
const handle = createLoggedHandler(logger);

async function renameDirectoryWithCaseHop(fromPath: string, toPath: string) {
  const tempPath = path.join(
    path.dirname(fromPath),
    `.dyad-rename-${path.basename(fromPath)}-${process.pid}-${Date.now()}`,
  );
  await fsPromises.rename(fromPath, tempPath);
  try {
    await fsPromises.rename(tempPath, toPath);
  } catch (error) {
    try {
      await fsPromises.rename(tempPath, fromPath);
    } catch (rollbackError) {
      logger.error(
        `Failed to restore ${fromPath} after case-hop rename failure:`,
        rollbackError,
      );
    }
    throw error;
  }
}

function sanitizeSnippetText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Converts a byte offset in UTF-8 encoded string to a character index.
 * Ripgrep provides byte offsets, but JavaScript strings use character indices.
 * This handles multi-byte UTF-8 characters (emojis, CJK, accented characters) correctly.
 */
function byteOffsetToCharIndex(text: string, byteOffset: number): number {
  // Cap the byte offset to the actual byte length of the string
  const totalBytes = Buffer.from(text, "utf8").length;
  const safeByteOffset = Math.min(byteOffset, totalBytes);

  // Find the character index by checking byte counts at each position
  // This correctly handles multi-byte characters
  for (let i = 0; i <= text.length; i++) {
    const bytesUpToIndex = Buffer.from(text.slice(0, i), "utf8").length;
    if (bytesUpToIndex >= safeByteOffset) {
      return i;
    }
  }

  return text.length;
}

function buildSnippetFromMatch({
  lineText,
  start,
  end,
  lineNumber,
}: {
  lineText: string;
  start: number;
  end: number;
  lineNumber: number;
}): NonNullable<AppFileSearchResult["snippets"]>[number] {
  const safeLine = lineText.replace(/\r?\n$/, "");
  // Convert byte offsets to character indices for proper UTF-8 handling
  const startChar = byteOffsetToCharIndex(safeLine, start);
  const endChar = byteOffsetToCharIndex(safeLine, end);
  const before = sanitizeSnippetText(safeLine.slice(0, startChar));
  const match = sanitizeSnippetText(safeLine.slice(startChar, endChar));
  const after = sanitizeSnippetText(safeLine.slice(endChar));

  return {
    before,
    match,
    after,
    line: lineNumber,
  };
}

async function copyDir(
  source: string,
  destination: string,
  filter?: (source: string) => boolean,
  options?: { excludeNodeModules?: boolean },
) {
  await fsPromises.cp(source, destination, {
    recursive: true,
    filter: (src: string) => {
      if (
        options?.excludeNodeModules &&
        path.basename(src) === "node_modules"
      ) {
        return false;
      }
      if (filter) {
        return filter(src);
      }
      return true;
    },
  });
}

const MAX_COPY_APP_ERROR_MESSAGE_LENGTH = 2_000;
const COPY_APP_ERROR_TRUNCATION_NOTICE = "\n… [error details truncated]";

function formatCopyAppDirectoryError(error: unknown): string {
  const summary = "Failed to copy app directory.";
  // Filesystem errors commonly contain the useful errno/reason alongside full
  // local paths. Reuse the hardened renderer projection so the cause is useful
  // without exposing paths, credentials, remotes, or unbounded output.
  const details = safeGithubOpsErrorMessage(error, "");
  if (!details) return summary;

  const message = `${summary}\n${details}`;
  if (message.length <= MAX_COPY_APP_ERROR_MESSAGE_LENGTH) return message;
  return `${message.slice(
    0,
    MAX_COPY_APP_ERROR_MESSAGE_LENGTH - COPY_APP_ERROR_TRUNCATION_NOTICE.length,
  )}${COPY_APP_ERROR_TRUNCATION_NOTICE}`;
}

async function searchAppFilesWithRipgrep({
  appPath,
  query,
}: {
  appPath: string;
  query: string;
}): Promise<AppFileSearchResult[]> {
  return new Promise((resolve, reject) => {
    const results = new Map<string, AppFileSearchResult>();
    const args = [
      "--json",
      "--no-config",
      "--ignore-case",
      "--fixed-strings",
      "--max-filesize",
      `${MAX_FILE_SEARCH_SIZE}`,
      ...RIPGREP_EXCLUDED_GLOBS.flatMap((glob) => ["--glob", glob]),
      query,
      ".",
    ];

    const rg = spawn(getRgExecutablePath(), args, { cwd: appPath });
    let buffer = "";

    rg.stdout.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (event.type !== "match" || !event.data) {
            continue;
          }

          const matchPath = event.data.path?.text as string;
          if (!matchPath) continue;

          const absolutePath = path.isAbsolute(matchPath)
            ? matchPath
            : path.join(appPath, matchPath);
          const relativePath = normalizePath(
            path.relative(appPath, absolutePath),
          );
          if (relativePath.startsWith("..")) {
            continue; // outside app directory
          }

          const lineText = event.data.lines?.text as string;
          const lineNumber = event.data.line_number as number;
          const submatch = event.data.submatches?.[0];
          if (
            typeof lineText !== "string" ||
            typeof lineNumber !== "number" ||
            !submatch
          ) {
            continue;
          }

          const snippet = buildSnippetFromMatch({
            lineText,
            start: submatch.start,
            end: submatch.end,
            lineNumber,
          });

          const existing = results.get(relativePath);
          if (!existing) {
            results.set(relativePath, {
              path: relativePath,
              matchesContent: true,
              snippets: [snippet],
            });
          } else {
            // Add snippet to existing result if it doesn't already exist (avoid duplicates)
            if (!existing.snippets) {
              existing.snippets = [];
            }
            // Only add if this line number isn't already in the snippets
            const existingLine = existing.snippets.find(
              (s) => s.line === snippet.line,
            );
            if (!existingLine) {
              existing.snippets.push(snippet);
            }
          }
        } catch (error) {
          logger.warn("Failed to parse ripgrep output line:", line, error);
        }
      }
    });

    rg.stderr.on("data", (data) => {
      const message = data.toString();
      if (message.toLowerCase().includes("binary file skipped")) {
        return;
      }
      logger.debug("ripgrep stderr:", message);
    });

    rg.on("close", (code) => {
      // rg exits with code 1 when no matches are found; treat as success
      if (code !== 0 && code !== 1) {
        reject(new Error(`ripgrep exited with code ${code}`));
        return;
      }
      resolve(Array.from(results.values()));
    });

    rg.on("error", (error) => {
      reject(error);
    });
  });
}

interface DeleteAppByIdOptions {
  allowMissing?: boolean;
  knownAppPath?: string;
  publishDisposal?: boolean;
}

async function removeAppFiles(appId: number, appPath: string): Promise<void> {
  try {
    // Use built-in retries because a dev server we just killed may still be
    // flushing writes to `.next/` or node_modules for a brief window — that
    // races with rm and surfaces as ENOTEMPTY/EBUSY without retries.
    await fsPromises.rm(appPath, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch (error: any) {
    logger.error(`Error deleting app files for app ${appId}:`, error);
    reportFsFailure("app_delete", error, { appPath });
    throw new Error(
      `App deleted from database, but failed to delete app files. Please delete app files from ${appPath} manually.\n\nError: ${error.message}`,
      { cause: error },
    );
  }
}

/**
 * Gate a relaunch on the app being back on its real database.
 *
 * Only Restart used to check this, so a user who hit the refusal could press
 * Run instead and bring the app up against the temporary test branch — the
 * exact outcome the check exists to prevent. And refusing on its own was a dead
 * end: Dyad wrote the swapped `.env.local` and offered no way to put the
 * original back. So retry the restore first — the same recovery the startup
 * sweep performs — and only refuse when that fails too.
 */
async function ensureAppOffTestBranch(appId: number): Promise<void> {
  const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
  if (!app) {
    return;
  }

  // The database row is the single crash-safe gate. It survives exactly the
  // restart where startup reconciliation may have failed and left the app
  // pointed at this durable branch id.
  if (!app.neonTestBranchId) {
    return;
  }

  const cleanupOnly = isTestBranchCleanupOnly(app.neonTestBranchId);
  let restored = false;
  try {
    restored = await restoreAppFromTestBranch(app);
  } catch (error) {
    logger.error(
      `App ${appId}: retrying the .env.local restore before relaunch failed: ${error}`,
    );
  }
  if (restored || cleanupOnly) {
    // Cleanup-only means `.env.local` was durably recorded as safe before the
    // remote delete was attempted. A Neon/API cleanup outage must not block a
    // relaunch, even if this best-effort retry itself threw.
    return;
  }
  throw new DyadError(
    "Dyad couldn't restore this app's real database settings after recording, so starting it now would run against the temporary test branch. Check your Neon connection, then try again so Dyad can finish recovery.",
    DyadErrorKind.Precondition,
  );
}

async function deleteAppById(
  appId: number,
  options: DeleteAppByIdOptions = {},
): Promise<void> {
  // Close coordinator admission before waiting for the global deletion queue
  // or recorder teardown. Otherwise a recording can enter while this app's
  // delete is queued behind another app, then hold the resources this deletion
  // needs until the session is explicitly stopped or times out.
  let appOperationDeletion: AppOperationDeletion;
  try {
    appOperationDeletion = appOperationCoordinator.beginAppDeletion(appId);
  } catch (error) {
    if (error instanceof AppDeletionInProgressError) {
      throw new DyadError(
        "This app is already being deleted.",
        DyadErrorKind.Precondition,
        { cause: error },
      );
    }
    throw error;
  }
  let deletedRow: typeof apps.$inferSelect | null = null;
  let deletionCommitted = false;
  const testDeletion = beginAppTestDeletion(appId);
  try {
    await endTestsForApp(appId);
    // A recording session already admitted before the fence holds this app's
    // resources until it ends. Stop that admitted owner before the exclusive
    // path drains the coordinator; nothing here needs the dev server back.
    const { envRestored } = await endRecordingForApp(appId, "app-stopped", {
      skipRestart: true,
    });
    if (!envRestored) {
      // The app directory is about to be removed, so a stale `.env.local`
      // inside it goes with it — this is diagnosis, not a refusal.
      logger.warn(
        `App ${appId}: isolation teardown couldn't restore .env.local before deletion`,
      );
    }

    // A teardown that couldn't restore the environment deliberately KEEPS the
    // temporary Neon branch, because the app row still records its id and the
    // startup sweep can reconcile it later. Deleting that row is what would
    // strand it, so the id has to come off the row — that also covers a
    // recording that ended long before this delete.
    //
    // Reported back by the exclusive path from the row it is about to delete,
    // rather than snapshotted here: the deletion fence above makes this the
    // final branch id admitted work could have persisted.
    const appRunDeletion = appRunActorService.beginAppDeletion(appId);
    let appRunDeletionCommitted = false;
    try {
      deletedRow = await appDeletionQueue.run(() =>
        deleteAppByIdExclusive(appId, options, appOperationDeletion, {
          seal: () => appRunDeletion.seal(),
          commit: () => {
            appRunDeletion.commit();
            appRunDeletionCommitted = true;
            deletionCommitted = true;
          },
        }),
      );
    } finally {
      if (appRunDeletionCommitted) {
        appRunDeletion.release();
      } else {
        appRunDeletion.abort();
      }
    }
  } finally {
    testDeletion.release();
    appOperationDeletion.release();
    // The deletion stopped the app's integration attempts; if it did not go
    // through, pick them back up. Only now: while the fence above was held,
    // a resumed attempt would be refused and recorded as failed.
    // Only this app's: another app's deletion may be stopping its own.
    if (!deletionCommitted) chatWorkspaceService.resumeIntegrationForApp(appId);
  }

  // The app row is gone, so nothing will ever ask for its parked draft or its
  // remembered spec writes again. Past the throw above on purpose, same as the
  // branch cleanup below: a deletion that failed leaves a live app whose
  // recording the user can still save.
  forgetAppRecordedDrafts(appId);

  // Retained screenshots/traces live outside the app directory, under
  // <userData>/test-artifacts, and are otherwise only replaced by the next run
  // of this same app — which will never happen now.
  await removeE2eTestArtifactsForApp(appId).catch((error) =>
    logger.warn(
      `App ${appId} was deleted but its retained test artifacts could not be removed: ${error}`,
    ),
  );

  // App IDs are never reused, so no later preview will clear these, and they
  // fill the cookie quota shared by every app previewed on plain localhost.
  await clearPreviewNamespacedCookies(appId).catch((error) =>
    logger.warn(
      `App ${appId} was deleted but its preview cookies could not be removed: ${error}`,
    ),
  );

  // Only after the deletion has committed — the throw above skips this. Doing
  // it earlier means a deletion that then fails leaves a live app pointed at a
  // database that no longer exists, which is worse than the leak it prevents.
  // Keyed on the tracked branch alone, NOT on the project id also being
  // present. An app unlinked from Neon after a recording still has a live
  // branch in the user's account, and requiring the project id here treated
  // exactly that case as "nothing to clean up" — the row went away and the
  // branch became unreachable without a word. `deleteTempTestBranch` reports
  // that state as a failure, which is what reaches the user below.
  const strandedMarker = deletedRow?.neonTestBranchId ?? null;
  if (strandedMarker && deletedRow) {
    // The row is gone, so nothing can reconcile this later. Logged loudly
    // rather than failing a deletion that has already happened — and named by
    // its branch id, since the stored value may be the cleanup-only marker
    // wrapping one and nobody can find that in Neon.
    const stranded = (detail: string) =>
      logger.error(
        `App ${appId} was deleted but its temporary Neon branch ${trackedBranchId(strandedMarker)} could not be removed; it must be deleted manually: ${detail}`,
      );
    try {
      // Both outcomes matter here. A rejection is the rare one; the ordinary
      // failure resolves false, because `deleteTempTestBranch` is best-effort
      // and normally leaves the id on the row for the startup sweep to retry —
      // a sweep that will find nothing now that the row is deleted. Treating
      // that as success is what loses the branch silently.
      if (!(await deleteTempTestBranch(deletedRow))) {
        stranded(
          deletedRow.neonProjectId
            ? "Neon rejected the delete"
            : "the app was no longer linked to a Neon project, so Dyad could not address the branch",
        );
      }
    } catch (error) {
      stranded(String(error));
    }
  }
}

/**
 * Resolves to the app row as it stood under the deletion lock immediately
 * before it was removed — the last point at which a concurrently-started
 * recording could still have written a new temporary Neon branch id onto it.
 * Null when there was no row to delete.
 */
async function deleteAppByIdExclusive(
  appId: number,
  options: DeleteAppByIdOptions = {},
  appOperationDeletion: AppOperationDeletion,
  appRunDeletion: {
    seal(): Promise<void>;
    commit(): void;
  },
): Promise<typeof apps.$inferSelect | null> {
  let versionPreviewDeletionStarted = false;
  let githubDeletionStarted = false;
  let coolifyDeletionStarted = false;
  let releaseStreamAdmissionBlock: (() => void) | undefined;
  let imageGenerationDeletion: ImageGenerationDeletionFence | undefined;
  let releaseChatCreation: (() => void) | undefined;
  const releaseChatActorAdmission: (() => void)[] = [];
  const releaseSubagentAdmission: (() => void)[] = [];
  let deletionCommitted = false;
  let imageGenerationCleanupFailed = false;
  let imageGenerationCleanupError: unknown;
  let deletedRow: typeof apps.$inferSelect | null = null;
  let appWorkspaces: ChatWorkspaceRow[] = [];
  try {
    versionPreviewActorService.beginAppDeletion(appId);
    versionPreviewDeletionStarted = true;
    releaseStreamAdmissionBlock = blockNewStreamsForApp(appId);
    githubOpsService.beginAppDeletion(appId);
    githubDeletionStarted = true;
    coolifyDeployRegistry.beginAppDeletion(appId);
    coolifyDeletionStarted = true;
    imageGenerationDeletion =
      imageGenerationActorService.beginAppDeletion(appId);
    releaseChatCreation = beginAppChatDeletion(appId);

    // Below the fences, not among them: draining a running deploy waits, and
    // every fence above has to be held before anything is allowed to wait.
    await coolifyDeployRegistry.dispose(appId);
    await versionPreviewActorService.prepareAppDeletion(appId);
    await imageGenerationActorService.prepareAppDeletion(
      imageGenerationDeletion,
    );
    // An integration attempt can hold the app's claims for many minutes
    // (validation), so stop it rather than wait for it.
    chatWorkspaceService.stopIntegrationForApp(appId);
    await appOperationDeletion.drain();
    // Actor cancellation can wait for an in-flight stream to finish writes.
    // Coordinator and actor admission are closed before either snapshot, so a
    // late child or turn cannot enter behind deletion.
    const appChats = await appOperationDeletion.runExclusive(() =>
      db.select({ id: chats.id }).from(chats).where(eq(chats.appId, appId)),
    );
    releaseChatActorAdmission.push(
      ...appChats.map(({ id: chatId }) => beginChatActorDeletion(chatId)),
    );
    releaseSubagentAdmission.push(
      ...appChats.map(({ id: chatId }) =>
        blockSubagentAdmissionsForChat(chatId),
      ),
    );
    for (const { id: chatId } of appChats) {
      releaseSubagentAdmission.push(
        await settleSubagentsForChatDeletion(chatId, "app-deleted"),
      );
    }
    await Promise.all(
      appChats.map(({ id: chatId }) =>
        waitForChatActorIdle(chatId, {
          cancelActive: true,
          cancellationCause: "app-deleted",
        }),
      ),
    );
    // Drain journal owners before removing their durable data; a late handoff
    // checkpoint or questionnaire settlement must not recreate deleted files.
    for (const { id: chatId } of appChats) {
      await userInputRegistry.settleChat(chatId);
      await settleChatActorsForDeletion(chatId, "app-deleted");
    }

    const { appPath, doomedRow } = await appOperationDeletion.runExclusive(
      async () => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!app) {
          if (options.allowMissing && options.knownAppPath) {
            await appRunDeletion.seal();
            appRunDeletion.commit();
            deletionCommitted = true;
            return { appPath: options.knownAppPath, doomedRow: null };
          }
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        if (runningApps.has(appId)) {
          const appInfo = runningApps.get(appId)!;
          try {
            logger.log(`Stopping app ${appId} before deletion.`);
            await stopAppByInfo(appId, appInfo);
          } catch (error: any) {
            logger.error(`Error stopping app ${appId} before deletion:`, error);
            // Continue with deletion even if stopping fails
          }
        }
        // Captured before the row delete cascades to them.
        appWorkspaces = listWorkspacesForApp(appId);
        await chatWorkspaceService.stopRuntimesForDeletedApp(appWorkspaces);

        await appRunDeletion.seal();
        // Re-read rather than reuse `app` from the top of this lock: the stop
        // above can clear the temporary-branch columns on its way out, and a
        // delete that queued behind a still-ending recording can arrive here with
        // an id that only landed on the row after that first read. This is the
        // last moment the row exists, so it is the only reading that can't go
        // stale before the delete.
        const doomedRow = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        try {
          // `doomedRow` for the same reason it is re-read above: the test-user
          // id can land on the row after the first read, and deleting from the
          // stale row would orphan that user in the user's Supabase project
          // with the row that reconciliation needs to find it already gone.
          const testUserDeleted = await deleteTempTestUser(doomedRow ?? app);
          if (!testUserDeleted) {
            throw new DyadError(
              "Failed to delete the app's temporary Supabase test user. Please retry app deletion.",
              DyadErrorKind.External,
            );
          }
          for (const { id: chatId } of appChats)
            await deleteChatJournals(chatId);
          await db.delete(apps).where(eq(apps.id, appId));
          appRunDeletion.commit();
          deletionCommitted = true;
          // Note: Associated chats will cascade delete
          if (options.publishDisposal !== false) {
            for (const { id: chatId } of appChats) {
              entityDisposalBus.publish({ kind: "chat", id: chatId });
            }
            entityDisposalBus.publish({ kind: "app", id: appId });
          }
        } catch (error: any) {
          logger.error(`Error deleting app ${appId} from database:`, error);
          throw new DyadError(
            `Failed to delete app from database: ${error.message}`,
            DyadErrorKind.External,
          );
        }
        return {
          appPath: getDyadAppPath(app.path),
          doomedRow: doomedRow ?? null,
        };
      },
    );
    deletedRow = doomedRow;

    const actorCleanup = await Promise.allSettled([
      versionPreviewActorService.disposeApp(appId),
      githubOpsActorService.disposeApp(appId),
      appRunActorService.disposeApp(appId),
    ]);
    for (const result of actorCleanup) {
      if (result.status === "rejected") {
        logger.warn(
          `Post-deletion actor cleanup failed for app ${appId}`,
          result.reason,
        );
      }
    }

    await chatWorkspaceService
      .cleanUpAfterAppDeletion(appWorkspaces)
      .catch((error) =>
        logger.warn(`Failed to clean up workspaces of app ${appId}`, error),
      );
    // Clear logs for this app to prevent memory leak
    appRuntimeService.clearRuntimeLogs(appId);
    getPtySessionManager().killForApp(appId);
    appRuntimeService.cleanup(appId);
    try {
      await removeAppFiles(appId, appPath);
    } catch (error) {
      // Database deletion is the authoritative state transition. A failed
      // best-effort filesystem cleanup must not make renderers treat the
      // already-deleted app as retryable or suppress contract invalidations.
      logger.warn(
        `App ${appId} was deleted, but its files require manual cleanup`,
        error,
      );
    }
  } finally {
    for (const release of releaseSubagentAdmission) release();
    for (const release of releaseChatActorAdmission) release();
    releaseChatCreation?.();
    try {
      if (imageGenerationDeletion) {
        try {
          await imageGenerationActorService.finishAppDeletion(
            imageGenerationDeletion,
            deletionCommitted,
          );
        } catch (error) {
          if (deletionCommitted) {
            logger.warn(
              `Post-deletion image-generation cleanup failed for app ${appId}`,
              error,
            );
          } else {
            imageGenerationCleanupFailed = true;
            imageGenerationCleanupError = error;
          }
        }
      }
    } finally {
      try {
        if (githubDeletionStarted) githubOpsService.endAppDeletion(appId);
        if (coolifyDeletionStarted) coolifyDeployRegistry.endAppDeletion(appId);
      } finally {
        try {
          if (versionPreviewDeletionStarted) {
            versionPreviewActorService.endAppDeletion(appId);
          }
        } finally {
          releaseStreamAdmissionBlock?.();
        }
      }
    }
  }
  if (imageGenerationCleanupFailed) throw imageGenerationCleanupError;
  return deletedRow;
}

export function registerAppHandlers() {
  registerCloudSandboxSyncUpdateListener();

  createTypedHandler(systemContracts.restartDyad, async () => {
    appRelaunchRequest.request();
    app.quit();
  });

  createTypedHandler(appContracts.createApp, async (event, params) => {
    if (params.firstPromptCreationOperationId) {
      firstPromptCreationRegistry.track(
        params.firstPromptCreationOperationId,
        event.sender,
      );
    }
    let app!: typeof apps.$inferSelect;
    let fullAppPath!: string;
    try {
      const appName = sanitizeAppDisplayName(params.name);

      // The display name the user typed conflicting is a hard error (they can
      // pick another); folder collisions below auto-resolve with a suffix.
      const nameConflict = await db.query.apps.findFirst({
        where: eq(apps.name, appName),
      });
      if (nameConflict) {
        throw new DyadError(
          `An app named "${appName}" already exists.`,
          DyadErrorKind.Conflict,
        );
      }

      const appPath = await resolveUniqueFolderName(
        slugifyAppFolderName(appName),
      );
      fullAppPath = getDyadAppPath(appPath);

      if (!isAppLocationAccessible(fullAppPath)) {
        throw new Error(
          `The path ${fullAppPath} is inaccessible. Please check your custom apps folder setting.`,
        );
      }

      // Create a new app
      const settings = readSettings();
      [app] = await db
        .insert(apps)
        .values({
          name: appName,
          path: appPath,
          needsAppBlueprint: settings.enableAppBlueprint,
          // Opt newly created apps into E2E testing when the user has enabled
          // the "testing for new apps" setting. Otherwise fall back to the
          // column default (off).
          testingEnabled: settings.enableTestingForNewApps ?? false,
        })
        .returning();
    } catch (error) {
      if (params.firstPromptCreationOperationId) {
        firstPromptCreationRegistry.commit(
          params.firstPromptCreationOperationId,
        );
      }
      throw error;
    }

    const cleanupFirstPromptCreation = async () => {
      try {
        await deleteAppById(app.id, {
          allowMissing: true,
          knownAppPath: fullAppPath,
          publishDisposal: false,
        });
      } finally {
        queryInvalidationBus.publish([{ family: "apps" }, { family: "chats" }]);
      }
    };

    try {
      const initialChatMode = await getInitialChatModeForNewChat(
        params.initialChatMode,
      );

      // Create an initial chat for this app
      const [chat] = await db
        .insert(chats)
        .values({
          appId: app.id,
          chatMode: initialChatMode,
          ...(await initialChatExecution()),
        })
        .returning();

      await createFromTemplate({
        fullAppPath,
      });

      // Ensure `.dyad/` is gitignored before the initial commit so the agent's
      // later `ensureDyadGitignored` call is a no-op and the app stays clean.
      // Otherwise the first template swap (e.g. from app-blueprint approval)
      // fails the clean-working-tree check.
      await ensureDyadGitignored(fullAppPath);

      // Initialize git repo and create first commit
      const commitHash = await gitService.initRepoWithInitialCommit({
        path: fullAppPath,
      });

      // Update chat with initial commit hash
      await db
        .update(chats)
        .set({
          initialCommitHash: commitHash,
        })
        .where(eq(chats.id, chat.id));

      const result = {
        app: { ...app, resolvedPath: fullAppPath },
        chatId: chat.id,
      };
      return result;
    } finally {
      if (params.firstPromptCreationOperationId) {
        await firstPromptCreationRegistry.complete(
          params.firstPromptCreationOperationId,
          cleanupFirstPromptCreation,
        );
      }
    }
  });

  createTypedHandler(appContracts.copyApp, async (_, params) => {
    const { appId, withHistory } = params;
    const newAppName = sanitizeAppDisplayName(params.newAppName);

    // The copy waits on the app's runtime-config claim so a recording's isolated
    // `.env.local` is never what gets copied. A recording holds that claim for
    // its whole session, so without this the dialog would spin behind it for up
    // to 30 minutes with nothing explaining the wait.
    assertNoActiveRecording(appId, "duplicate this app");

    // Refusing an active recording isn't enough: a session whose teardown
    // FAILED leaves no active recording but a raw branch marker on the row and
    // an `.env.local` that may still point at the temporary branch. Copying
    // that produces an app with no marker of its own — nothing can reconcile
    // it, and it talks to a database that gets deleted out from under it.
    // Recover first, exactly as a recording start does; if that fails, refuse
    // rather than duplicate an app into an unrecoverable state.
    //
    // Before coordinator admission because `restoreAppFromTestBranch` takes the
    // same per-app claims this handler is about to hold. The recheck under
    // those claims happens below, once the row can't move.
    const appBeforeCopy = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });
    if (appBeforeCopy?.neonTestBranchId) {
      let restored = false;
      try {
        restored = await restoreAppFromTestBranch(appBeforeCopy);
      } catch (error) {
        logger.error(
          `App ${appId}: failed to recover a prior test branch before duplicating: ${error}`,
        );
      }
      if (!restored) {
        throw new DyadError(
          "Dyad couldn't restore this app's real database settings from a previous test or recording session. Retry after checking the Neon connection.",
          DyadErrorKind.Precondition,
        );
      }
    }

    // 1. Check if an app with the new name already exists. The user typed
    // this name, so a conflict is a hard error; folder collisions below
    // auto-resolve with a suffix (two distinct names can share a slug).
    const existingApp = await db.query.apps.findFirst({
      where: eq(apps.name, newAppName),
    });

    if (existingApp) {
      throw new DyadError(
        `An app named "${newAppName}" already exists.`,
        DyadErrorKind.Conflict,
      );
    }

    return appOperationCoordinator.run(
      {
        appId,
        operation: "copy-app",
        resources: [
          readAppResource("app-path"),
          readAppResource("runtime-config"),
        ],
        // Repeated here so the refusal is atomic with admission. The preflight
        // above still runs first — it has to precede `restoreAppFromTestBranch`,
        // which takes these same claims — but a recording can start in the gap
        // between the two, and only this one can't be raced.
        refuseWhenRecording: "duplicate this app",
      },
      async () => {
        // 2. Find the original app while its path and runtime configuration are
        // stable. Recording temporarily rewrites `.env.local`; waiting for its
        // write claim prevents that isolated credential set from being copied
        // into a new app that has no recovery metadata.
        const originalApp = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!originalApp) {
          throw new DyadError(
            "Original app not found.",
            DyadErrorKind.NotFound,
          );
        }

        // The recovery above ran before admission, so a test run could have
        // started and failed in the window since. A cleanup-only marker is
        // fine — it means the env is real and only the remote branch is still
        // pending deletion. A raw one means `.env.local` may still target the
        // temporary branch, which is exactly what must not be copied.
        if (
          originalApp.neonTestBranchId &&
          !isTestBranchCleanupOnly(originalApp.neonTestBranchId)
        ) {
          throw new DyadError(
            "Dyad couldn't restore this app's real database settings from a previous test or recording session. Retry after checking the Neon connection.",
            DyadErrorKind.Precondition,
          );
        }

        const newFolderName = await resolveUniqueFolderName(
          slugifyAppFolderName(newAppName),
        );
        const originalAppPath = getDyadAppPath(originalApp.path);
        const newAppPath = getDyadAppPath(newFolderName);

        if (!isAppLocationAccessible(newAppPath)) {
          throw new Error(
            `The path ${newAppPath} is inaccessible. Please check your custom apps folder setting.`,
          );
        }

        // 3. Copy the app folder
        try {
          await copyDir(
            originalAppPath,
            newAppPath,
            (source: string) => {
              if (!withHistory && path.basename(source) === ".git") {
                return false;
              }
              // Isolated chat workspaces stay with the original app. Copying
              // their registrations would leave the copy's branches "checked
              // out" in another app's worktrees.
              if (source === path.join(originalAppPath, ".git", "worktrees")) {
                return false;
              }
              return true;
            },
            { excludeNodeModules: true },
          );
        } catch (error) {
          logger.error("Failed to copy app directory:", error);
          throw new DyadError(
            formatCopyAppDirectoryError(error),
            DyadErrorKind.External,
            { cause: error },
          );
        }

        if (!withHistory) {
          // Initialize git repo and create first commit
          await gitService.initRepoWithInitialCommit({ path: newAppPath });
        }

        // 4. Create a new app entry in the database
        const [newDbApp] = await db
          .insert(apps)
          .values({
            name: newAppName,
            path: newFolderName,
            // Explicitly set these to null because we don't want to copy them over.
            // Note: we could just leave them out since they're nullable field, but this
            // is to make it explicit we intentionally don't want to copy them over.
            supabaseProjectId: null,
            githubOrg: null,
            githubRepo: null,
            installCommand: originalApp.installCommand,
            startCommand: originalApp.startCommand,
          })
          .returning();

        // The copy uses the same plugin configurations as the original.
        // Best-effort: the copy already exists, and a missing assignment
        // only means the user picks configurations for it again.
        try {
          db.transaction((tx) => copyPluginAssignments(tx, appId, newDbApp.id));
        } catch (error) {
          logger.warn(
            `App ${appId}: failed to copy plugin configurations to app ${newDbApp.id}`,
            error,
          );
        }

        if (withHistory) {
          const originalVersionMetadata = await db.query.versions.findMany({
            where: eq(versions.appId, appId),
          });
          const copiedVersionMetadata = originalVersionMetadata
            .filter((version) => version.isFavorite || version.note)
            .map((version) => ({
              appId: newDbApp.id,
              commitHash: version.commitHash,
              // neonDbTimestamp intentionally omitted: duplicated apps get their
              // own Neon branches, so snapshot timestamps from the original app
              // do not apply.
              isFavorite: version.isFavorite,
              note: version.note,
            }));

          if (copiedVersionMetadata.length > 0) {
            await db.insert(versions).values(copiedVersionMetadata);
          }
        }

        return { app: newDbApp };
      },
    );
  });

  createTypedHandler(appContracts.getApp, async (_, appId) => {
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    // Get app files
    const appPath = getDyadAppPath(app.path);
    let files: string[] = [];

    try {
      files = getFilesRecursively(appPath, appPath);
      // Normalize the path to use forward slashes so file tree (UI)
      // can parse it more consistently across platforms.
      files = files.map((path) => normalizePath(path));
    } catch (error) {
      logger.error(`Error reading files for app ${appId}:`, error);
      // Return app even if files couldn't be read
    }

    let supabaseProjectName: string | null = null;
    const settings = readSettings();
    const supabaseSelfHosted = getSupabaseSelfHostedInstanceSummary(
      app.supabaseProjectId,
    );
    // Check for multi-organization credentials or legacy single account
    const hasSupabaseCredentials =
      (app.supabaseOrganizationSlug &&
        settings.supabase?.organizations?.[app.supabaseOrganizationSlug]
          ?.accessToken?.value) ||
      settings.supabase?.accessToken?.value;
    if (supabaseSelfHosted) {
      supabaseProjectName = supabaseSelfHosted.name;
    } else if (app.supabaseProjectId && hasSupabaseCredentials) {
      try {
        supabaseProjectName = await getSupabaseProjectName(
          app.supabaseParentProjectId || app.supabaseProjectId,
          app.supabaseOrganizationSlug ?? undefined,
        );
      } catch (error) {
        logger.warn(
          `Failed to load Supabase project name for app ${appId}; returning the app without it.`,
          error,
        );
      }
    }

    let vercelTeamSlug: string | null = null;
    if (app.vercelTeamId) {
      vercelTeamSlug = await getVercelTeamSlug(app.vercelTeamId);
    }

    // Which Publish tab to open on; carried here so the panel has the answer
    // in the same load it already waits for.
    const [cloudflareConnection, coolifyConnection] = await Promise.all([
      db.query.cloudflareAppConnections.findFirst({
        where: eq(cloudflareAppConnections.appId, appId),
        columns: { id: true },
      }),
      db.query.coolifyAppConnections.findFirst({
        where: eq(coolifyAppConnections.appId, appId),
        columns: { id: true },
      }),
    ]);

    return {
      ...app,
      files,
      frameworkType: detectFrameworkType(appPath),
      resolvedPath: appPath,
      supabaseProjectName,
      supabaseSelfHosted,
      vercelTeamSlug,
      deploymentProvidersInUse: {
        vercel: Boolean(app.vercelProjectId),
        cloudflare: cloudflareConnection !== undefined,
        coolify: coolifyConnection !== undefined,
      },
    };
  });

  createTypedHandler(appContracts.listApps, async () => {
    const allApps = await db.query.apps.findMany({
      orderBy: [desc(apps.createdAt)],
    });
    const appsWithResolvedPath = allApps.map((app) => ({
      ...app,
      resolvedPath: getDyadAppPath(app.path),
    }));
    return {
      apps: appsWithResolvedPath,
    };
  });

  createTypedHandler(appContracts.readAppFile, async (_, params) => {
    const { appId, filePath } = params;
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(app.path);
    const fullPath = safeJoin(appPath, filePath);

    try {
      return await readAppFileForEditor({
        rootPath: appPath,
        filePath: fullPath,
        displayPath: filePath,
      });
    } catch (error) {
      if (isDyadError(error)) throw error;
      logger.error(`Error reading file ${filePath} for app ${appId}:`, error);
      throw new DyadError("Failed to read file", DyadErrorKind.External, {
        cause: error,
      });
    }
  });

  // Do NOT use typed handler for this, it contains sensitive information.
  registerTrustedIpcHandler("get-env-vars", async () => {
    const envVars: Record<string, string | undefined> = {};
    const providers = await getLanguageModelProviders();
    for (const provider of providers) {
      if (provider.envVarName) {
        envVars[provider.envVarName] = getEnvVar(provider.envVarName);
      }
    }
    // Azure setup detection needs the resource name in addition to its API key.
    envVars["AZURE_RESOURCE_NAME"] = getEnvVar("AZURE_RESOURCE_NAME");
    return envVars;
  });

  createTypedHandler(appContracts.runApp, async (_, params) => {
    // A recording owns the resources ensureAppOffTestBranch uses for its whole
    // lifetime. End it first, just like Stop/Restart, so Run cannot queue behind
    // a session that only the user ending that very session would release.
    await endRecordingForApp(params.appId, "app-stopped", {
      skipRestart: true,
    });

    // Restart refuses to relaunch onto a `.env.local` isolation teardown
    // couldn't restore; so must Run, or the refusal is trivially routed around
    // by stopping the app and starting it again.
    await ensureAppOffTestBranch(params.appId);
    await appRunActorService.dispatchStart(params.appId, {
      operationId: params.invocationRef?.operationId ?? randomUUID(),
      startedAt: Date.now(),
    });
  });

  createTypedHandler(appContracts.stopApp, async (_, { appId }) => {
    // A recording session holds this app's lock until it ends, so stopping
    // would sit behind it for up to 30 minutes. The recording exists to observe
    // the running app; the app stopping ends it. `skipRestart` because the app
    // is on its way down — teardown still restores `.env.local`, it just
    // doesn't bring the dev server back up for us to stop again.
    const { envRestored } = await endRecordingForApp(appId, "app-stopped", {
      skipRestart: true,
    });
    if (!envRestored) {
      // Not a refusal — the app is going down either way, and refusing would
      // leave it running. The user already gets this as an error toast via
      // `recording:ended`; this is the main-process trail for diagnosing why a
      // later Run comes up on the wrong database.
      logger.error(
        `App ${appId}: isolation teardown couldn't restore .env.local while stopping; the app is still pointed at the temporary test branch`,
      );
    }
    const snapshot = await appRunActorService.getRunState(appId);
    if (snapshot.type === "idle") return;
    await appRunActorService.dispatchStop(appId, {
      operationId: randomUUID(),
      startedAt: Date.now(),
      activeInvocationRef: snapshot.invocationRef,
    });
  });

  createTypedHandler(
    appContracts.getCloudSandboxStatus,
    async (event, params) => {
      const { appId } = params;
      const appInfo = runningApps.get(appId);

      if (!appInfo || appInfo.mode !== "cloud" || !appInfo.cloudSandboxId) {
        return null;
      }
      const sandboxId = appInfo.cloudSandboxId;
      const invocationRef = appInfo.invocationRef;

      try {
        const status = await getCloudSandboxStatus(sandboxId);
        const latestAppInfo = runningApps.get(appId);
        const sameInvocation = invocationRef
          ? !!latestAppInfo?.invocationRef &&
            sameInvocationRef(latestAppInfo.invocationRef, invocationRef)
          : !latestAppInfo?.invocationRef;
        if (
          latestAppInfo !== appInfo ||
          latestAppInfo.cloudSandboxId !== sandboxId ||
          !sameInvocation
        ) {
          return null;
        }
        const previewChanged =
          appInfo.cloudPreviewUrl !== status.previewUrl ||
          appInfo.cloudPreviewAuthToken !== status.previewAuthToken;
        appInfo.cloudPreviewUrl = status.previewUrl;
        appInfo.cloudPreviewAuthToken = status.previewAuthToken;

        if (previewChanged && appInfo.proxyWorker) {
          await ensureProxyForRunningApp({
            appId,
            output: invocationRef
              ? appRunActorService.outputFor(appId, invocationRef)
              : getIpcAppRuntimeOutput(event.sender),
            originalUrl: status.previewUrl,
            mode: "cloud",
            invocationRef,
          });
        } else {
          appInfo.originalUrl = status.previewUrl;
        }

        return {
          ...status,
          localSyncErrorMessage: appInfo.cloudSyncErrorMessage ?? null,
        };
      } catch (error) {
        logger.error(
          `Failed to fetch cloud sandbox status for app ${appId}:`,
          error,
        );
        throw new DyadError(
          formatCloudSandboxError(error),
          DyadErrorKind.External,
        );
      }
    },
  );

  createTypedHandler(
    appContracts.createCloudSandboxShareLink,
    async (_, params) => {
      const { appId, expiresInSeconds } = params;
      const appInfo = runningApps.get(appId);

      if (!appInfo || appInfo.mode !== "cloud" || !appInfo.cloudSandboxId) {
        throw new DyadError(
          `App ${appId} is not running in cloud mode`,
          DyadErrorKind.External,
        );
      }

      try {
        return await createCloudSandboxShareLink(appInfo.cloudSandboxId, {
          expiresInSeconds,
        });
      } catch (error) {
        logger.error(
          `Failed to create cloud sandbox share link for app ${appId}:`,
          error,
        );
        throw new DyadError(
          formatCloudSandboxError(error),
          DyadErrorKind.External,
        );
      }
    },
  );

  createTypedHandler(appContracts.restartApp, async (_, params) => {
    // Same reasoning as stopApp: the restart tears down the dev server the
    // recording is observing, and the session would otherwise hold the app's
    // lock until the 30-minute cap. Isolation setup restarts the server through
    // `executeApp` directly, so it doesn't end the session it is preparing.
    // `skipRestart` because this handler is itself the restart; without it
    // teardown brings the dev server back and then so do we.
    await endRecordingForApp(params.appId, "app-stopped", {
      skipRestart: true,
    });
    await ensureAppOffTestBranch(params.appId);
    await appRunActorService.dispatchRestart(params.appId, {
      operationId: params.invocationRef?.operationId ?? randomUUID(),
      startedAt: Date.now(),
      removeNodeModules: params.removeNodeModules ?? false,
      recreateSandbox: params.recreateSandbox ?? false,
    });
  });

  createTypedHandler(appContracts.editAppFile, async (_, params) => {
    let { appId, filePath, content } = params;
    // It should already be normalized, but just in case.
    filePath = normalizePath(filePath);
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(app.path);
    const fullPath = safeJoin(appPath, filePath);

    if (app.neonProjectId && app.neonDevelopmentBranchId) {
      try {
        await storeDbTimestampAtCurrentVersion({
          appId: app.id,
        });
      } catch (error) {
        logger.error("Error storing Neon timestamp at current version:", error);
        throw new Error(
          "Could not store Neon timestamp at current version; database versioning functionality is not working: " +
            error,
        );
      }
    }

    // Ensure directory exists
    const dirPath = path.dirname(fullPath);
    await fsPromises.mkdir(dirPath, { recursive: true });

    try {
      await fsPromises.writeFile(fullPath, content, "utf-8");

      // Check if git repository exists and stage the change. Saves are staged
      // (not committed) so edits spanning multiple files can be reviewed and
      // committed together from the code editor's Commit menu.
      if (fs.existsSync(path.join(appPath, ".git"))) {
        await gitService.stageFile({
          path: appPath,
          filepath: filePath,
        });
      }
    } catch (error: any) {
      logger.error(`Error writing file ${filePath} for app ${appId}:`, error);
      throw new DyadError(
        `Failed to write file: ${error.message}`,
        DyadErrorKind.External,
      );
    }

    queueCloudSandboxSnapshotSync({
      appId,
      changedPaths: [filePath],
    });

    if (app.supabaseProjectId) {
      // Check if shared module was modified - redeploy all functions
      if (isSharedServerModule(filePath)) {
        try {
          logger.info(
            `Shared module ${filePath} modified, redeploying all Supabase functions`,
          );
          const settings = readSettings();
          const deployErrors = await deployAllSupabaseFunctions({
            appId,
            appPath,
            supabaseProjectId: app.supabaseProjectId,
            supabaseOrganizationSlug: app.supabaseOrganizationSlug ?? null,
            skipPruneEdgeFunctions: settings.skipPruneEdgeFunctions ?? false,
          });
          if (deployErrors.length > 0) {
            return {
              warning: `File saved, but some Supabase functions failed to deploy: ${deployErrors.join(", ")}`,
            };
          }
        } catch (error) {
          if (isSupabaseFunctionSyncSkipped(error)) {
            return { warning: `File saved. ${error.message}` };
          }
          logger.error(
            `Error redeploying Supabase functions after shared module change:`,
            error,
          );
          return {
            warning: `File saved, but failed to redeploy Supabase functions: ${error}`,
          };
        }
      } else if (isServerFunction(filePath)) {
        // Regular function file - deploy just this function
        try {
          const functionName = extractFunctionNameFromPath(filePath);
          await deploySupabaseFunction({
            appId,
            supabaseProjectId: app.supabaseProjectId,
            functionName,
            appPath,
            organizationSlug: app.supabaseOrganizationSlug ?? null,
          });
        } catch (error) {
          if (isSupabaseFunctionSyncSkipped(error)) {
            return { warning: `File saved. ${error.message}` };
          }
          logger.error(`Error deploying Supabase function ${filePath}:`, error);
          return {
            warning: `File saved, but failed to deploy Supabase function: ${filePath}: ${error}`,
          };
        }
      }
    }

    return {};
  });

  createTypedHandler(appContracts.deleteApp, async (_, params) => {
    await deleteAppById(params.appId);
  });

  createTypedHandler(appContracts.deleteApps, async (_, params) => {
    const results: {
      appId: number;
      success: boolean;
      error?: string;
    }[] = [];

    await Promise.all(
      params.appIds.map(async (appId) => {
        try {
          await deleteAppById(appId);
          results.push({ appId, success: true });
        } catch (error: any) {
          logger.error(`Error deleting app ${appId} in bulk delete:`, error);
          results.push({
            appId,
            success: false,
            error: error?.message ?? String(error),
          });
        }
      }),
    );

    return { results };
  });

  createTypedHandler(appContracts.addToFavorite, async (_, params) => {
    const { appId } = params;
    return appOperationCoordinator.run(
      {
        appId,
        operation: "toggle-favorite",
        resources: ["metadata"],
      },
      async () => {
        try {
          // Fetch the current isFavorite value
          const result = await db
            .select({ isFavorite: apps.isFavorite })
            .from(apps)
            .where(eq(apps.id, appId))
            .limit(1);

          if (result.length === 0) {
            throw new DyadError(
              `App with ID ${appId} not found.`,
              DyadErrorKind.NotFound,
            );
          }

          const currentIsFavorite = result[0].isFavorite;

          // Toggle the isFavorite value
          const updated = await db
            .update(apps)
            .set({ isFavorite: !currentIsFavorite })
            .where(eq(apps.id, appId))
            .returning({ isFavorite: apps.isFavorite });

          if (updated.length === 0) {
            throw new Error(
              `Failed to update favorite status for app ID ${appId}.`,
            );
          }

          // Return the updated isFavorite value
          return { isFavorite: updated[0].isFavorite };
        } catch (error: any) {
          logger.error(
            `Error in add-to-favorite handler for app ID ${appId}:`,
            error,
          );
          throw new DyadError(
            `Failed to toggle favorite status: ${error.message}`,
            DyadErrorKind.External,
          );
        }
      },
    );
  });

  createTypedHandler(appContracts.setTestingEnabled, async (_, params) => {
    const { appId, enabled } = params;
    return appOperationCoordinator.run(
      {
        appId,
        operation: "set-testing-enabled",
        resources: ["metadata"],
      },
      async () => {
        const updated = await db
          .update(apps)
          .set({ testingEnabled: enabled })
          .where(eq(apps.id, appId))
          .returning({ testingEnabled: apps.testingEnabled });

        if (updated.length === 0) {
          throw new DyadError(
            `App with ID ${appId} not found.`,
            DyadErrorKind.NotFound,
          );
        }

        return { testingEnabled: updated[0].testingEnabled };
      },
    );
  });

  createTypedHandler(appContracts.renameApp, async (_, params) => {
    const { appId, autoResolveConflicts } = params;
    return appOperationCoordinator.run(
      {
        appId,
        operation: "rename-app",
        resources: ["app-path", "repository", "runtime"],
        // A rename stops the dev server and moves the directory the recording
        // is capturing against. Refusing beats queueing behind the session's
        // whole-lifetime claims, which the coordinator would do with no timeout.
        refuseWhenRecording: "rename this app",
      },
      async () => {
        let appName = sanitizeAppDisplayName(params.appName);
        let appPath = params.appPath;
        // Check if app exists
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!app) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        // Security: reject NEW absolute paths - rename-app should only accept relative paths for new paths
        // Absolute paths should only be set through change-app-location handler
        // If the path is changing and it's absolute, reject it
        if (appPath !== app.path && path.isAbsolute(appPath)) {
          throw new Error(
            "Absolute paths are not allowed when renaming an app folder. Please use a relative folder name only. To change the storage location, use the 'Change location' button.",
          );
        }

        // Validate the folder name only when the path changes — a
        // display-name-only rename passes the existing path back unchanged, and
        // legacy folders that predate the naming policy must keep working.
        if (appPath !== app.path) {
          const validationError = validateAppFolderName(appPath);
          if (validationError) {
            throw new DyadError(validationError, DyadErrorKind.Validation);
          }
        }

        // If the current path is absolute, preserve the directory and only
        // change the folder name. Otherwise, resolve against the base path.
        const resolveCandidatePath = (folderName: string) =>
          path.isAbsolute(app.path)
            ? path.join(path.dirname(app.path), folderName)
            : getDyadAppPath(folderName);

        if (autoResolveConflicts) {
          // Blueprint approval: resolve the display-name suffix first, then
          // derive the folder from the final name so they track each other.
          const resolvedName = await resolveUniqueAppName(appName, {
            excludeAppId: appId,
          });
          if (resolvedName !== appName) {
            appName = resolvedName;
            appPath = slugifyAppFolderName(resolvedName);
          }
          appPath = await resolveUniqueFolderName(appPath, {
            excludeAppId: appId,
            resolveCandidate: resolveCandidatePath,
          });
        } else {
          // Check for conflicts with existing apps
          const nameConflict = await db.query.apps.findFirst({
            where: eq(apps.name, appName),
          });

          if (nameConflict && nameConflict.id !== appId) {
            throw new DyadError(
              `An app with the name '${appName}' already exists`,
              DyadErrorKind.Conflict,
            );
          }
        }

        const pathChanged = appPath !== app.path;
        const currentResolvedPath = getDyadAppPath(app.path);
        const newAppPath = resolveCandidatePath(appPath);

        let hasPathConflict = false;
        if (!autoResolveConflicts && pathChanged) {
          const allApps = await db.query.apps.findMany();
          // Compare case-insensitively: macOS and Windows filesystems are
          // case-insensitive by default, so `My-App` and `my-app` collide.
          hasPathConflict = allApps.some((existingApp) => {
            if (existingApp.id === appId) {
              return false;
            }
            return (
              getDyadAppPath(existingApp.path).toLowerCase() ===
              newAppPath.toLowerCase()
            );
          });
        }

        if (hasPathConflict) {
          throw new DyadError(
            `An app with the path '${newAppPath}' already exists`,
            DyadErrorKind.Conflict,
          );
        }

        // Stop the app if it's running
        if (runningApps.has(appId)) {
          const appInfo = runningApps.get(appId)!;
          try {
            await stopAppByInfo(appId, appInfo);
          } catch (error: any) {
            logger.error(`Error stopping app ${appId} before renaming:`, error);
            throw new Error(
              `Failed to stop app before renaming: ${error.message}`,
            );
          }
        }

        const oldAppPath = currentResolvedPath;
        if (newAppPath !== oldAppPath) {
          // Before the repository moves: see `settleE2eTestCleanupsForApp`.
          await settleE2eTestCleanupsForApp(appId);
        }
        // A case-only rename (e.g. `MyApp` -> `myapp`) targets the same
        // physical directory on case-insensitive filesystems (macOS/Windows
        // defaults), so copy-then-delete would destroy the app. fs.rename
        // handles case-only changes correctly on those filesystems.
        const isCaseOnlyRename =
          newAppPath !== oldAppPath &&
          newAppPath.toLowerCase() === oldAppPath.toLowerCase();
        // Only move files if needed
        if (isCaseOnlyRename) {
          try {
            await renameDirectoryWithCaseHop(oldAppPath, newAppPath);
          } catch (error: any) {
            logger.error(
              `Error renaming app directory from ${oldAppPath} to ${newAppPath}:`,
              error,
            );
            throw new DyadError(
              `Failed to move app files: ${error.message}`,
              DyadErrorKind.External,
            );
          }
        } else if (newAppPath !== oldAppPath) {
          // Move app files
          try {
            // Check if destination directory already exists
            if (fs.existsSync(newAppPath)) {
              throw new DyadError(
                `Destination path '${newAppPath}' already exists`,
                DyadErrorKind.Conflict,
              );
            }

            // Create parent directory if it doesn't exist
            await fsPromises.mkdir(path.dirname(newAppPath), {
              recursive: true,
            });

            // Copy the directory without node_modules
            await copyDir(oldAppPath, newAppPath, undefined, {
              excludeNodeModules: true,
            });
          } catch (error: any) {
            logger.error(
              `Error moving app files from ${oldAppPath} to ${newAppPath}:`,
              error,
            );
            if (isDyadError(error)) {
              throw error;
            }
            // Attempt cleanup if destination exists (partial copy may have occurred)
            if (fs.existsSync(newAppPath)) {
              try {
                await fsPromises.rm(newAppPath, {
                  recursive: true,
                  force: true,
                });
              } catch (cleanupError) {
                logger.warn(
                  `Failed to clean up partial move at ${newAppPath}:`,
                  cleanupError,
                );
              }
            }
            throw new DyadError(
              `Failed to move app files: ${error.message}`,
              DyadErrorKind.External,
            );
          }

          try {
            // Delete the old directory
            await fsPromises.rm(oldAppPath, { recursive: true, force: true });
          } catch (error: any) {
            // Why is this just a warning? This happens quite often on Windows
            // because it has an aggressive file lock.
            //
            // Not deleting the old directory is annoying, but not a big deal
            // since the user can do it themselves if they need to.
            logger.warn(
              `Error deleting old app directory ${oldAppPath}:`,
              error,
            );
          }
        }

        // Update app in database
        // If the current path was absolute, store the new absolute path; otherwise store the relative path
        const pathToStore = path.isAbsolute(app.path) ? newAppPath : appPath;
        try {
          await db
            .update(apps)
            .set({
              name: appName,
              path: pathToStore,
            })
            .where(eq(apps.id, appId))
            .returning();

          if (newAppPath !== oldAppPath) {
            await chatWorkspaceService.reconnectAfterAppMove(appId);
          }
          return { name: appName, path: pathToStore };
        } catch (error: any) {
          // Attempt to rollback the file move
          if (isCaseOnlyRename) {
            try {
              await renameDirectoryWithCaseHop(newAppPath, oldAppPath);
            } catch (rollbackError) {
              logger.error(
                `Failed to rollback case-only rename during rename error:`,
                rollbackError,
              );
            }
          } else if (newAppPath !== oldAppPath) {
            try {
              // Copy back from new to old
              await copyDir(newAppPath, oldAppPath, undefined, {
                excludeNodeModules: true,
              });
              // Delete the new directory
              await fsPromises.rm(newAppPath, { recursive: true, force: true });
            } catch (rollbackError) {
              logger.error(
                `Failed to rollback file move during rename error:`,
                rollbackError,
              );
            }
          }

          logger.error(`Error updating app ${appId} in database:`, error);
          throw new DyadError(
            `Failed to update app in database: ${error.message}`,
            DyadErrorKind.External,
          );
        }
      },
    );
  });

  // Resolves a display name to the exact folder name it would produce
  // (slug + collision suffix), so the UI can preview it before submitting.
  createTypedHandler(appContracts.previewAppFolderName, async (_, params) => {
    const displayName = sanitizeAppDisplayName(params.name);
    const app = params.appId
      ? await db.query.apps.findFirst({ where: eq(apps.id, params.appId) })
      : undefined;
    const resolveCandidate =
      app && path.isAbsolute(app.path)
        ? (folderName: string) => path.join(path.dirname(app.path), folderName)
        : undefined;
    const folderName = await resolveUniqueFolderName(
      slugifyAppFolderName(displayName),
      { excludeAppId: params.appId, resolveCandidate },
    );
    return { folderName };
  });

  createTypedHandler(systemContracts.resetAll, async () => {
    const appRunReset = appRunActorService.beginReset();
    const subagentResetPromise = settleAllSubagentsForReset();
    let releaseSubagentReset: (() => void) | undefined;
    let appRunResetCommitted = false;
    let appRunResetCompleted = false;
    versionPreviewService.beginReset();
    githubOpsService.beginReset();
    imageGenerationService.beginReset();
    try {
      releaseSubagentReset = await subagentResetPromise;
      logger.log("start: resetting all apps and settings.");
      appRuntimeService.cleanupAll();
      // Stop all running apps first
      logger.log("stopping all running apps...");
      const runningAppIds = Array.from(runningApps.keys());
      for (const appId of runningAppIds) {
        try {
          const appInfo = runningApps.get(appId)!;
          await stopAppByInfo(appId, appInfo);
        } catch (error) {
          logger.error(`Error stopping app ${appId} during reset:`, error);
          // Continue with reset even if stopping fails
        }
      }
      logger.log("all running apps stopped.");
      await appRunReset.seal();
      await appRunActorService.disposeAllApps();
      logger.log("all app run actors disposed.");
      await githubOpsActorService.disposeAllApps();
      logger.log("all GitHub operation actors disposed.");
      await imageGenerationActorService.disposeAllApps();
      logger.log("all image generation actors disposed.");
      await coolifyDeployRegistry.disposeAll();
      logger.log("all Coolify deployment machines disposed.");
      await versionPreviewActorService.disposeAllApps();
      logger.log("all version preview actors disposed.");
      // Determine the paths of all apps in the database so that we can delete them.
      // We do the deletion last, so technically this is a TOCTOU race, but
      // it allows us to do the deletion last after removing the database
      const allAppPaths = await db.select({ appPath: apps.path }).from(apps);
      // To resolve app paths later
      const basePath = getDyadAppsBaseDirectory();
      logger.log("deleting database...");
      await userInputRegistry.settleAll();
      // 1. Drop the database by closing the singleton and deleting SQLite files
      const dbFilePaths = getDatabaseFilePaths();
      closeDatabase();
      // Closing the database is the last reversible boundary. Commit before
      // deleting any SQLite file so a partial sidecar deletion cannot reopen
      // app-run admission against a partially reset database.
      appRunReset.commit();
      appRunResetCommitted = true;
      for (const dbFilePath of dbFilePaths) {
        if (fs.existsSync(dbFilePath)) {
          await fsPromises.unlink(dbFilePath);
          logger.log(`Database file deleted: ${dbFilePath}`);
        }
      }
      logger.log("database deleted.");
      logger.log("deleting settings...");
      // 2. Remove settings
      const userDataPath = getUserDataPath();
      const settingsPath = path.join(userDataPath, "user-settings.json");

      if (fs.existsSync(settingsPath)) {
        await fsPromises.unlink(settingsPath);
        logger.log(`Settings file deleted: ${settingsPath}`);
      }
      await clearLegacyWindowSessionPersistence(userDataPath);
      logger.log("Window session persistence deleted.");
      // The private halves of the Coolify deploy keys. Nothing else deletes
      // them: they are keyed by repository, not by app, so they outlive both
      // the app that generated them and the settings holding the token.
      //
      // Best-effort. Past the commit above, a throw runs neither branch of the
      // finally, so the app-run fence stays held until a restart — too much to
      // pay for a key file the filesystem happened not to release.
      try {
        await fsPromises.rm(deployKeyDirPath(), {
          recursive: true,
          force: true,
        });
        logger.log("Coolify deploy keys deleted.");
      } catch (error) {
        logger.warn("Could not delete the Coolify deploy keys:", error);
      }
      // Reset base directory cache to default, because settings are gone anyway
      invalidateDyadAppsBaseDirectoryCache();
      logger.log("settings deleted.");
      // 3. Remove all app files recursively
      // Doing this last because it's the most time-consuming and the least important
      // in terms of resetting the app state.
      logger.log("removing all app files...");
      // Delete any app paths that were in the database before we deleted it
      for (const { appPath } of allAppPaths) {
        // We don't rely on getDyadAppPath here because we've already cleared the settings
        const resolvedAppPath = path.isAbsolute(appPath)
          ? appPath
          : path.join(basePath, appPath);
        await fsPromises.rm(resolvedAppPath, {
          recursive: true,
          force: true,
        });
      }
      const dyadAppPath = getDefaultDyadAppsDirectory();
      // Delete the default `dyad-apps` folder, even if the user no longer uses it
      if (fs.existsSync(dyadAppPath)) {
        await fsPromises.rm(dyadAppPath, { recursive: true, force: true });
        // Recreate the base directory
        await fsPromises.mkdir(dyadAppPath, { recursive: true });
      }
      logger.log("all app files removed.");
      logger.log("reset all complete.");
      appRunResetCompleted = true;
    } finally {
      releaseSubagentReset?.();
      if (appRunResetCompleted) {
        appRunReset.release();
      } else if (!appRunResetCommitted) {
        appRunReset.abort();
      }
      imageGenerationService.endReset();
      githubOpsService.endReset();
      versionPreviewService.endReset();
    }
  });

  createTypedHandler(systemContracts.getAppVersion, async () => {
    // Read version from package.json at project root
    const packageJsonPath = path.resolve(__dirname, "..", "..", "package.json");
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    return { version: packageJson.version };
  });

  createTypedHandler(appContracts.renameBranch, async (_, params) => {
    const { appId, oldBranchName, newBranchName } = params;
    return appOperationCoordinator.run(
      {
        appId,
        operation: "rename-branch",
        resources: [readAppResource("app-path"), "repository"],
        refuseWhenRecording: "rename this branch",
      },
      async () => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!app) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }
        const appPath = getDyadAppPath(app.path);

        try {
          // Check if the old branch exists
          const branches = await gitListBranches({ path: appPath });
          if (!branches.includes(oldBranchName)) {
            throw new DyadError(
              `Branch '${oldBranchName}' not found.`,
              DyadErrorKind.NotFound,
            );
          }

          // Check if the new branch name already exists
          if (branches.includes(newBranchName)) {
            // If newBranchName is 'main' and oldBranchName is 'master',
            // and 'main' already exists, we might want to allow this if 'main' is the current branch
            // and just switch to it, or delete 'master'.
            // For now, let's keep it simple and throw an error.
            throw new Error(
              `Branch '${newBranchName}' already exists. Cannot rename.`,
            );
          }

          await gitRenameBranch({
            path: appPath,
            oldBranch: oldBranchName,
            newBranch: newBranchName,
          });
          chatWorkspaceService.onBranchRenamed({
            appId,
            oldBranch: oldBranchName,
            newBranch: newBranchName,
          });
          logger.info(
            `Branch renamed from '${oldBranchName}' to '${newBranchName}' for app ${appId}`,
          );
        } catch (error: any) {
          logger.error(
            `Failed to rename branch for app ${appId}: ${error.message}`,
          );
          throw new Error(
            `Failed to rename branch '${oldBranchName}' to '${newBranchName}': ${error.message}`,
          );
        }
      },
    );
  });

  createTypedHandler(appContracts.respondToAppInput, async (_, params) => {
    const { appId, response } = params;
    if (response !== "y" && response !== "n") {
      throw new DyadError(
        `Invalid response: ${response}`,
        DyadErrorKind.Validation,
      );
    }
    const appInfo = runningApps.get(appId);

    if (!appInfo) {
      throw new DyadError(
        `App ${appId} is not running`,
        DyadErrorKind.External,
      );
    }

    const { process } = appInfo;
    if (!process) {
      throw new Error(
        `App ${appId} is running in ${appInfo.mode} mode and does not accept stdin responses.`,
      );
    }

    if (!process.stdin) {
      throw new DyadError(
        `App ${appId} process has no stdin available`,
        DyadErrorKind.External,
      );
    }

    try {
      // Write the response to stdin with a newline
      process.stdin.write(`${response}\n`);
      logger.debug(`Sent response '${response}' to app ${appId} stdin`);
    } catch (error: any) {
      logger.error(`Error sending response to app ${appId}:`, error);
      throw new DyadError(
        `Failed to send response to app: ${error.message}`,
        DyadErrorKind.External,
      );
    }
  });

  createTypedHandler(appContracts.searchAppFiles, async (_, params) => {
    const { appId, query } = params;
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const appRecord = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!appRecord) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(appRecord.path);

    // Search file contents with ripgrep
    const contentMatches = await searchAppFilesWithRipgrep({
      appPath,
      query: trimmedQuery,
    });

    return contentMatches;
  });

  // search-app is not in app contracts - keep using handle
  handle(
    "search-app",
    async (_, searchQuery: string): Promise<AppSearchResult[]> => {
      return searchApps(searchQuery);
    },
  );

  // Handler for adding logs to central store from renderer
  createTypedHandler(miscContracts.addLog, async (_, entry) => {
    addLog(entry);
  });

  createTypedHandler(miscContracts.addLogs, async (_, { entries }) => {
    addLogs(entries);
  });

  // Handler for clearing logs for a specific app
  createTypedHandler(miscContracts.clearLogs, async (_, { appId }) => {
    appRuntimeService.clearRuntimeLogs(appId);
  });

  // select-app-location is not in app contracts - keep using handle
  handle(
    "select-app-location",
    async (
      _,
      { defaultPath }: { defaultPath?: string },
    ): Promise<{ path: string | null; canceled: boolean }> => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
        title: "Select a folder where this app will be stored",
        defaultPath,
      });

      if (result.canceled || !result.filePaths[0]) {
        return { path: null, canceled: true };
      }

      return { path: result.filePaths[0], canceled: false };
    },
  );

  createTypedHandler(appContracts.updateAppCommands, async (_, params) => {
    const { appId, installCommand, startCommand } = params;

    const app = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });

    if (!app) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const trimmedInstall = installCommand?.trim() || null;
    const trimmedStart = startCommand?.trim() || null;

    // Both commands must be provided together, or both must be null
    if ((trimmedInstall === null) !== (trimmedStart === null)) {
      throw new Error(
        "Both install and start commands are required when customizing",
      );
    }

    await db
      .update(apps)
      .set({
        installCommand: trimmedInstall,
        startCommand: trimmedStart,
      })
      .where(eq(apps.id, appId));

    logger.info(`Updated commands for app ${appId}`);
  });

  createTypedHandler(appContracts.changeAppLocation, async (_, params) => {
    const { appId, parentDirectory } = params;

    if (!parentDirectory) {
      throw new DyadError(
        "No destination folder provided.",
        DyadErrorKind.External,
      );
    }

    if (!path.isAbsolute(parentDirectory)) {
      throw new DyadError(
        "Please select an absolute destination folder.",
        DyadErrorKind.External,
      );
    }

    const normalizedParentDir = path.normalize(parentDirectory);

    return appOperationCoordinator.run(
      {
        appId,
        operation: "change-app-location",
        resources: ["app-path", "repository", "runtime"],
        // Moves the directory out from under the running dev server the
        // recording is capturing.
        refuseWhenRecording: "move this app",
      },
      async () => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!app) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        const currentResolvedPath = getDyadAppPath(app.path);
        // Extract app folder name from current path (works for both absolute and relative paths)
        const appFolderName = path.basename(
          path.isAbsolute(app.path) ? app.path : currentResolvedPath,
        );
        const nextResolvedPath = path.join(normalizedParentDir, appFolderName);

        if (currentResolvedPath === nextResolvedPath) {
          // Path hasn't changed, but we should update to absolute path format if needed
          if (!path.isAbsolute(app.path)) {
            await db
              .update(apps)
              .set({ path: nextResolvedPath })
              .where(eq(apps.id, appId));
          }
          return {
            resolvedPath: nextResolvedPath,
          };
        }

        const allApps = await db.query.apps.findMany();
        const conflict = allApps.some(
          (existingApp) =>
            existingApp.id !== appId &&
            getDyadAppPath(existingApp.path) === nextResolvedPath,
        );

        if (conflict) {
          throw new Error(
            `Another app already exists at '${nextResolvedPath}'. Please choose a different folder.`,
          );
        }

        if (fs.existsSync(nextResolvedPath)) {
          throw new Error(
            `Destination path '${nextResolvedPath}' already exists. Please choose an empty folder.`,
          );
        }

        // Check if source path exists - if not, just update the DB path without copying
        const sourceExists = fs.existsSync(currentResolvedPath);
        if (!sourceExists) {
          logger.warn(
            `Source path ${currentResolvedPath} does not exist. Updating database path only.`,
          );
          await db
            .update(apps)
            .set({ path: nextResolvedPath })
            .where(eq(apps.id, appId));
          return {
            resolvedPath: nextResolvedPath,
          };
        }

        if (runningApps.has(appId)) {
          const appInfo = runningApps.get(appId)!;
          try {
            await stopAppByInfo(appId, appInfo);
          } catch (error: any) {
            logger.error(`Error stopping app ${appId} before moving:`, error);
            throw new DyadError(
              `Failed to stop app before moving: ${error.message}`,
              DyadErrorKind.External,
            );
          }
        }

        await fsPromises.mkdir(normalizedParentDir, { recursive: true });
        // Before the repository moves: see `settleE2eTestCleanupsForApp`.
        await settleE2eTestCleanupsForApp(appId);

        try {
          // Copy the directory without node_modules
          await copyDir(currentResolvedPath, nextResolvedPath, undefined, {
            excludeNodeModules: true,
          });

          // Update path to absolute path
          await db
            .update(apps)
            .set({ path: nextResolvedPath })
            .where(eq(apps.id, appId));

          try {
            await fsPromises.rm(currentResolvedPath, {
              recursive: true,
              force: true,
            });
          } catch (error: any) {
            logger.warn(
              `Error deleting old app directory ${currentResolvedPath}:`,
              error,
            );
          }

          await chatWorkspaceService.reconnectAfterAppMove(appId);
          return {
            resolvedPath: nextResolvedPath,
          };
        } catch (error: any) {
          // Attempt cleanup if destination exists (partial copy may have occurred)
          if (fs.existsSync(nextResolvedPath)) {
            try {
              await fsPromises.rm(nextResolvedPath, {
                recursive: true,
                force: true,
              });
            } catch (cleanupError) {
              logger.warn(
                `Failed to clean up partial move at ${nextResolvedPath}:`,
                cleanupError,
              );
            }
          }
          logger.error(
            `Error moving app files from ${currentResolvedPath} to ${nextResolvedPath}:`,
            error,
          );
          throw new DyadError(
            `Failed to move app files: ${error.message}`,
            DyadErrorKind.External,
          );
        }
      },
    );
  });

  // Handler for selecting an app for preview (updates lastViewedAt to prevent GC)
  createTypedHandler(appContracts.selectAppForPreview, async (_, params) => {
    const { appId } = params;
    if (appId !== null) {
      logger.debug(`App ${appId} selected for preview`);
      setCurrentlySelectedAppId(appId);
    } else {
      logger.debug("No app selected for preview");
      setCurrentlySelectedAppId(null);
    }
  });

  // Screenshot handlers
  createTypedHandler(appContracts.getCurrentCommitHash, async (_, params) => {
    const { appId } = params;

    const appRecord = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });
    if (!appRecord) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(appRecord.path);
    try {
      const commitHash = await getCurrentCommitHash({ path: appPath });
      return { commitHash };
    } catch {
      return { commitHash: null };
    }
  });

  createTypedHandler(appContracts.saveAppScreenshot, async (_, params) => {
    const { appId, dataUrl, commitHash } = params;

    // Validate data URL format
    if (!/^data:image\/(png|jpe?g|webp);base64,/.test(dataUrl)) {
      throw new DyadError(
        "Invalid screenshot data URL format",
        DyadErrorKind.Validation,
      );
    }

    // Enforce a max size of 5 MB
    const MAX_DATA_URL_LENGTH = 5 * 1024 * 1024;
    if (dataUrl.length > MAX_DATA_URL_LENGTH) {
      throw new DyadError(
        "Screenshot data URL exceeds maximum allowed size",
        DyadErrorKind.Validation,
      );
    }

    if (!SCREENSHOT_FILENAME_REGEX.test(`${commitHash}.png`)) {
      logger.warn(
        `Skipping screenshot save for app ${appId}: unexpected commit hash format`,
      );
      return;
    }

    await appOperationCoordinator.run(
      {
        appId,
        operation: "save-app-screenshot",
        resources: [readAppResource("app-path"), "media"],
      },
      async () => {
        const appRecord = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!appRecord) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        const appPath = getDyadAppPath(appRecord.path);
        const screenshotDir = path.join(appPath, DYAD_SCREENSHOT_DIR_NAME);
        await fsPromises.mkdir(screenshotDir, { recursive: true });

        const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Data, "base64");
        await fsPromises.writeFile(
          path.join(screenshotDir, `${commitHash}.png`),
          buffer,
        );

        // Prune: keep only the newest MAX_SCREENSHOTS_PER_APP by mtime.
        try {
          const screenshots = await readScreenshotEntries(screenshotDir);
          for (const extra of screenshots.slice(MAX_SCREENSHOTS_PER_APP)) {
            await fsPromises
              .unlink(path.join(screenshotDir, extra.name))
              .catch(() => {});
          }
        } catch (err) {
          logger.warn(`Failed to prune screenshots for app ${appId}`, err);
        }
      },
    );
  });

  createTypedHandler(appContracts.listAppScreenshots, async (_, params) => {
    const { appId } = params;

    const appRecord = await db.query.apps.findFirst({
      where: eq(apps.id, appId),
    });
    if (!appRecord) {
      throw new DyadError("App not found", DyadErrorKind.NotFound);
    }

    const appPath = getDyadAppPath(appRecord.path);
    const screenshotDir = path.join(appPath, DYAD_SCREENSHOT_DIR_NAME);

    const entries = await readScreenshotEntries(screenshotDir);
    const screenshots = entries.map(({ name }) => ({
      commitHash: name.slice(0, -".png".length),
      url: `dyad-media://media/${encodeURIComponent(appRecord.path)}/${DYAD_SCREENSHOT_DIR_NAME}/${name}`,
    }));
    return { screenshots };
  });

  createTypedHandler(appContracts.listAppThumbnails, async (_, params) => {
    const { appIds } = params;
    if (appIds.length === 0) {
      return { thumbnails: [] };
    }

    const records = await db.query.apps.findMany({
      where: inArray(apps.id, appIds),
    });
    const recordById = new Map(records.map((r) => [r.id, r]));

    const thumbnails = await Promise.all(
      appIds.map(async (appId) => {
        const record = recordById.get(appId);
        if (!record) {
          return { appId, thumbnailUrl: null };
        }
        const appPath = getDyadAppPath(record.path);
        const screenshotDir = path.join(appPath, DYAD_SCREENSHOT_DIR_NAME);
        const entries = await readScreenshotEntries(screenshotDir);
        const latest = entries[0];
        if (!latest) {
          return { appId, thumbnailUrl: null };
        }
        const thumbnailUrl = `dyad-media://media/${encodeURIComponent(record.path)}/${DYAD_SCREENSHOT_DIR_NAME}/${latest.name}`;
        return { appId, thumbnailUrl };
      }),
    );

    return { thumbnails };
  });

  // Test-only: flip needs_app_blueprint for an imported app so E2E tests can
  // exercise the blueprint flow (imports default to 0; only createApp sets it).
  if (IS_TEST_BUILD) {
    registerTrustedIpcHandler(
      "test:get-app-process-id",
      async (_event, { appName }: { appName: string }) => {
        const appRecord = await db.query.apps.findFirst({
          where: eq(apps.name, appName),
        });
        if (!appRecord) throw new Error(`No app found for name=${appName}`);
        return runningApps.get(appRecord.id)?.processId ?? null;
      },
    );
    registerTrustedIpcHandler(
      "test:set-needs-app-blueprint",
      async (
        _event,
        { appName, value }: { appName: string; value: boolean },
      ) => {
        const result = await db
          .update(apps)
          .set({ needsAppBlueprint: value })
          .where(eq(apps.name, appName))
          .returning({ id: apps.id });
        if (result.length === 0) {
          throw new Error(`No app found for name=${appName}`);
        }
      },
    );
    registerTrustedIpcHandler(
      "test:set-neon-auth-fixture",
      async (_event, { appName }: { appName: string }) => {
        // apps.name is not unique, so resolve and assert BEFORE writing: an
        // update-then-check has already overwritten every matching row's Neon
        // columns by the time it throws, and nothing rolls that back.
        const matches = await db
          .select({ id: apps.id })
          .from(apps)
          .where(eq(apps.name, appName));
        if (matches.length !== 1) {
          throw new DyadError(
            `Expected exactly one app named ${appName}, but matched ${matches.length}`,
            DyadErrorKind.Validation,
          );
        }
        const updated = await db
          .update(apps)
          .set({
            neonProjectId: "test-project-id",
            neonDevelopmentBranchId: "test-development-branch-id",
            neonActiveBranchId: "test-development-branch-id",
            neonDevelopmentAuthCookieSecret: "test-cookie-secret",
          })
          .where(eq(apps.id, matches[0].id))
          .returning({ id: apps.id });
        // The row can be deleted between the lookup and the write; a zero-row
        // update would otherwise report success and leave the E2E to fail later
        // on a fixture that was never applied.
        if (updated.length !== 1) {
          throw new DyadError(
            `App ${appName} was deleted before the Neon auth fixture was applied`,
            DyadErrorKind.NotFound,
          );
        }
      },
    );
  }

  // Start the garbage collection for idle apps
  startAppGarbageCollection();
}
