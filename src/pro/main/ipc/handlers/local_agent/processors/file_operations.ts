/**
 * Shared file operations for both XML-based (Build mode) and Tool-based (Local Agent) processing
 */

import log from "electron-log";
import {
  execGit,
  gitCommit,
  gitAddAll,
  getCurrentCommitHash,
  getGitUncommittedFiles,
} from "@/ipc/utils/git_utils";
import { parseDyadCommitTrailers } from "@/shared/dyad_commit_trailers";
import {
  deployAffectedSupabaseFunctions,
  supabaseFunctionEntryExists,
  type SupabaseDeployProgress,
} from "../../../../../../supabase_admin/supabase_utils";
import {
  describeSupabaseDeployScope,
  formatSupabaseDeployScopeTitleSuffix,
  type SupabaseDeployScope,
} from "../../../../../../supabase_admin/supabase_deploy_scope";
import { readSettings } from "../../../../../../main/settings";
import {
  escapeXmlAttr,
  escapeXmlContent,
  type AgentContext,
} from "../tools/types";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  deleteSupabaseFunction,
  withSupabaseFunctionDeployment,
} from "@/supabase_admin/supabase_management_client";
import { isSupabaseFunctionSyncSkipped } from "@/supabase_admin/supabase_function_sync_skip";
import { readAppResource } from "@/ipc/services/app_operation_coordinator";
import { runWorkspaceScopedOperation } from "@/ipc/services/workspace_coordination";

const logger = log.scope("file_operations");

export interface FileOperationResult {
  success: boolean;
  error?: string;
  warning?: string;
  /** Some functions failed to deploy or delete; the warning says which. */
  partialFailure?: boolean;
}

export { supabaseFunctionEntryExists } from "../../../../../../supabase_admin/supabase_utils";

export function isSupabaseFunctionNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    (error as { response?: { status?: unknown } }).response?.status === 404
  );
}

export async function reconcileDeferredFunctionOperations(params: {
  pendingDeploys: string[];
  pendingDeletes: string[];
  functionExists: (functionName: string) => boolean | Promise<boolean>;
}): Promise<{ deploys: string[]; deletes: string[] }> {
  const deploys = new Set<string>();
  const deletes = new Set<string>();
  const affectedFunctions = new Set([
    ...params.pendingDeploys,
    ...params.pendingDeletes,
  ]);
  for (const functionName of affectedFunctions) {
    if (await params.functionExists(functionName)) {
      // The final local function exists, so deploy its final contents.
      deploys.add(functionName);
    } else {
      // The final local function is absent, so do not deploy a stale version.
      deletes.add(functionName);
    }
  }
  return { deploys: [...deploys], deletes: [...deletes] };
}

export function renderSupabaseDeployStatus(
  progress: SupabaseDeployProgress,
  scope?: SupabaseDeployScope,
): string {
  const isComplete =
    progress.phase === "finished" || progress.phase === "failed";
  const title =
    (progress.phase === "finished"
      ? `Supabase functions deployed: ${progress.completed}/${progress.total} complete`
      : progress.phase === "failed"
        ? `Supabase functions failed to deploy: ${progress.completed}/${progress.total} complete`
        : `Deploying Supabase functions: ${progress.completed}/${progress.total} complete (${progress.active} active, ${progress.queued} queued)`) +
    formatSupabaseDeployScopeTitleSuffix(scope);
  const state =
    progress.phase === "failed"
      ? "aborted"
      : progress.phase === "finished"
        ? "finished"
        : "pending";
  const content = [
    ...(scope ? [describeSupabaseDeployScope(scope), ""] : []),
    `${progress.succeeded} succeeded`,
    `${progress.failed} failed`,
    `${progress.active} active`,
    `${progress.queued} queued`,
  ];
  if (progress.functionName) {
    content.push(`Latest: ${progress.functionName}`);
  }

  return `<dyad-status title="${escapeXmlAttr(title)}" state="${state}">\n${escapeXmlContent(content.join("\n"))}${isComplete ? "\n</dyad-status>" : ""}`;
}

/**
 * Deploy all Supabase functions (after shared module changes)
 */
export async function deployAllFunctionsIfNeeded(
  ctx: Pick<
    AgentContext,
    | "appId"
    | "appPath"
    | "supabaseProjectId"
    | "supabaseOrganizationSlug"
    | "isSharedModulesChanged"
    | "sharedServerModulePaths"
    | "pendingFunctionDeploys"
    | "pendingFunctionDeletes"
    | "onXmlStream"
    | "onXmlComplete"
    | "abortSignal"
  > &
    Partial<Pick<AgentContext, "workspaceCoordinationKey">>,
): Promise<FileOperationResult> {
  if (
    !ctx.supabaseProjectId ||
    (!ctx.isSharedModulesChanged &&
      ctx.pendingFunctionDeploys.length === 0 &&
      (ctx.pendingFunctionDeletes?.length ?? 0) === 0)
  ) {
    return { success: true };
  }
  const supabaseProjectId = ctx.supabaseProjectId;

  try {
    return await withSupabaseFunctionDeployment(
      {
        appId: ctx.appId,
        supabaseProjectId,
        signal: ctx.abortSignal,
        operation: "reconcile Local Agent Supabase functions",
        sync: {
          organizationSlug: ctx.supabaseOrganizationSlug ?? null,
          functionNames: [
            ...ctx.pendingFunctionDeploys,
            ...(ctx.pendingFunctionDeletes ?? []),
          ],
          sharedModulesChanged: ctx.isSharedModulesChanged,
          sharedModulePaths: ctx.sharedServerModulePaths,
        },
        // An isolated turn deploys its own worktree's functions.
        sourceWorkspace:
          ctx.workspaceCoordinationKey === undefined
            ? undefined
            : {
                coordinationKey: ctx.workspaceCoordinationKey,
                appPath: ctx.appPath,
              },
      },
      async (operation, appPath) => {
        try {
          const deferred = await reconcileDeferredFunctionOperations({
            pendingDeploys: ctx.pendingFunctionDeploys,
            pendingDeletes: ctx.pendingFunctionDeletes ?? [],
            functionExists: (functionName) =>
              supabaseFunctionEntryExists(appPath, functionName),
          });
          const settings = readSettings();
          const preservedDeletes = settings.skipPruneEdgeFunctions
            ? deferred.deletes
            : [];
          const deleteErrors: string[] = [];
          let deletesProcessed = false;
          const deleteDeferredFunctions = async () => {
            // Check completion first: a late cancel after deletes already ran
            // must not turn a finished deployment into a reported failure.
            if (deletesProcessed) return;
            ctx.abortSignal?.throwIfAborted();
            deletesProcessed = true;
            operation.releaseResources(["repository", "provider"]);
            for (const functionName of settings.skipPruneEdgeFunctions
              ? []
              : deferred.deletes) {
              try {
                ctx.abortSignal?.throwIfAborted();
                await deleteSupabaseFunction({
                  supabaseProjectId,
                  functionName,
                  organizationSlug: ctx.supabaseOrganizationSlug ?? null,
                  signal: ctx.abortSignal,
                });
              } catch (error) {
                ctx.abortSignal?.throwIfAborted();
                // Deferred queues can contain a function that was created and removed
                // before root finalization, or one another path already removed.
                if (isSupabaseFunctionNotFoundError(error)) continue;
                deleteErrors.push(`${functionName}: ${error}`);
              }
            }
          };
          let deployErrors: string[] = [];
          let deployScope: SupabaseDeployScope | undefined;
          if (ctx.isSharedModulesChanged || deferred.deploys.length > 0) {
            try {
              deployErrors = await deployAffectedSupabaseFunctions({
                appPath,
                supabaseProjectId,
                supabaseOrganizationSlug: ctx.supabaseOrganizationSlug ?? null,
                // A worktree never prunes what it lacks: the app's folder and
                // other chats' worktrees may have deployed those functions.
                skipPruneEdgeFunctions:
                  (settings.skipPruneEdgeFunctions ?? false) ||
                  ctx.workspaceCoordinationKey !== undefined,
                sharedModulesChanged: ctx.isSharedModulesChanged,
                changedSharedModulePaths: ctx.sharedServerModulePaths,
                pendingFunctionDeploys: deferred.deploys,
                onSnapshotCaptured: deleteDeferredFunctions,
                signal: ctx.abortSignal,
                onScopeResolved: (scope) => {
                  deployScope = scope;
                },
                onProgress: (progress: SupabaseDeployProgress) => {
                  const statusXml = renderSupabaseDeployStatus(
                    progress,
                    deployScope,
                  );
                  if (
                    progress.phase === "finished" ||
                    progress.phase === "failed"
                  ) {
                    ctx.onXmlComplete(statusXml);
                  } else {
                    ctx.onXmlStream(statusXml);
                  }
                },
              });
            } catch (error) {
              ctx.abortSignal?.throwIfAborted();
              deployErrors.push(
                `Failed to prepare Supabase functions: ${error}`,
              );
            }
          }
          // Inventory/shared capture can fail before invoking the callback.
          // Confirmed removals must still run under deployment ownership.
          await deleteDeferredFunctions();

          if (
            preservedDeletes.length > 0 ||
            deleteErrors.length > 0 ||
            deployErrors.length > 0
          ) {
            const warnings: string[] = [];
            if (preservedDeletes.length > 0) {
              warnings.push(
                `Kept remote Supabase function(s) ${preservedDeletes.join(", ")} because "Keep extra Supabase edge functions" is enabled.`,
              );
            }
            if (deleteErrors.length > 0 || deployErrors.length > 0) {
              warnings.push(
                deleteErrors.length === 0
                  ? `Some Supabase functions failed to deploy: ${deployErrors.join(", ")}`
                  : `Some Supabase function operations failed: ${[
                      ...deleteErrors.map((error) => `delete ${error}`),
                      ...deployErrors,
                    ].join(", ")}`,
              );
            }
            return {
              success: true,
              warning: warnings.join(" "),
              ...(deleteErrors.length > 0 || deployErrors.length > 0
                ? { partialFailure: true }
                : {}),
            };
          }

          return { success: true };
        } catch (error) {
          return {
            success: false,
            error: `Failed to redeploy Supabase functions: ${error}`,
          };
        }
      },
    );
  } catch (error) {
    if (isSupabaseFunctionSyncSkipped(error)) {
      return { success: true, warning: error.message };
    }
    return {
      success: false,
      error: `Failed to redeploy Supabase functions: ${error}`,
    };
  }
}

/**
 * Commit all changes
 */
export async function commitAllChanges(
  ctx: Pick<
    AgentContext,
    "appId" | "appPath" | "fileMutationCount" | "supabaseProjectId"
  > &
    Partial<
      Pick<
        AgentContext,
        | "workspaceCoordinationKey"
        | "isolatedWorkspace"
        | "chatId"
        | "messageId"
        | "preCommitRunCount"
        | "preCommitLastRunPassed"
        | "preCommitFileMutationCountAtLastRun"
      >
    > & {
      /** The commit the turn started from, when known. */
      turnStartCommitHash?: string | null;
    },
  chatSummary?: string,
): Promise<{
  commitHash?: string;
}> {
  // An isolated workspace has its own index and HEAD, so its checkpoint only
  // needs that workspace's repository claim, not the original folder's.
  return runWorkspaceScopedOperation(
    {
      appId: ctx.appId,
      workspaceKey: ctx.workspaceCoordinationKey,
      operation: "commit current Local Agent app changes",
      appResources: [readAppResource("app-path")],
      workspaceResources: ["repository"],
      refuseWhenRecording:
        ctx.workspaceCoordinationKey === undefined
          ? "create a Local Agent checkpoint"
          : undefined,
    },
    async () => {
      try {
        // Check for uncommitted changes
        const uncommittedFiles = await getGitUncommittedFiles({
          path: ctx.appPath,
        });
        const trimmedChatSummary = chatSummary?.trim();
        const isolatedMessage = (committedInTurn: boolean) =>
          ctx.isolatedWorkspace &&
          ctx.chatId !== undefined &&
          ctx.messageId !== undefined
            ? buildIsolatedTurnCommitMessage({
                summary: trimmedChatSummary,
                changedFiles: uncommittedFiles,
                committedInTurn,
                chatId: ctx.chatId,
                messageId: ctx.messageId,
                branch: ctx.isolatedWorkspace.branch,
                targetBranch: ctx.isolatedWorkspace.targetBranch,
                preCommitRan: (ctx.preCommitRunCount ?? 0) > 0,
                preCommitPassed: ctx.preCommitLastRunPassed,
                preCommitSawFinalEdits:
                  ctx.preCommitFileMutationCountAtLastRun ===
                  (ctx.fileMutationCount ?? 0),
              })
            : undefined;
        const message =
          isolatedMessage(false) ??
          (trimmedChatSummary || `(${uncommittedFiles.length} files changed)`);
        let commitHash: string | undefined;

        if (uncommittedFiles.length > 0) {
          await gitAddAll({ path: ctx.appPath });
          try {
            commitHash = await gitCommit({
              path: ctx.appPath,
              message: message,
              // Low-level gitCommit is hook-free. Local Agent verification is
              // owned by run_pre_commit so a failing hook cannot prevent versioning.
            });
          } catch (error) {
            logger.error(
              `Failed to commit extra files: ${uncommittedFiles.join(", ")}`,
              error,
            );
          }
        } else if ((ctx.fileMutationCount ?? 0) > 0) {
          // Another concurrent finalizer may already have checkpointed this
          // turn's shared-tree edits. Preserve an immutable review/restore
          // target instead of treating the clean checkpoint as hashless.
          try {
            commitHash = await getCurrentCommitHash({ path: ctx.appPath });
          } catch (error) {
            logger.warn("Failed to resolve the clean checkpoint HEAD", error);
          }
          // In a worktree, a command such as `git commit` may have committed
          // the turn's edits itself. Restore needs this turn's `Dyad-*`
          // trailers on the checkpoint, so add an empty commit that has them.
          const tagged = isolatedMessage(true);
          if (tagged && commitHash && commitHash === ctx.turnStartCommitHash) {
            // HEAD has not moved: the edits were undone, or were only to files
            // Git ignores. HEAD belongs to an earlier turn, and recording it
            // for this one would make Restore roll that turn back too.
            commitHash = undefined;
          } else if (
            commitHash &&
            tagged &&
            ctx.turnStartCommitHash &&
            !(await isTurnCheckpoint(
              ctx.appPath,
              commitHash,
              ctx.chatId!,
              ctx.messageId!,
            ))
          ) {
            try {
              commitHash = await gitCommit({
                path: ctx.appPath,
                message: tagged,
                allowEmpty: true,
              });
            } catch (error) {
              logger.error("Failed to tag the turn's checkpoint", error);
            }
          }
        }

        return {
          commitHash,
        };
      } catch (error) {
        logger.error(`Failed to commit changes: ${error}`);
        throw new DyadError(
          `Failed to commit changes: ${error}`,
          DyadErrorKind.External,
        );
      }
    },
  );
}

/** Whether `commit` is tagged as this chat's checkpoint for this turn. A
 * command can reuse an earlier turn's message (`git commit -C HEAD`). */
async function isTurnCheckpoint(
  appPath: string,
  commit: string,
  chatId: number,
  messageId: number,
): Promise<boolean> {
  const result = await execGit(
    ["show", "-s", "--format=%B", commit, "--"],
    appPath,
  );
  if (result.exitCode !== 0) return false;
  const origin = parseDyadCommitTrailers(result.stdout);
  return origin.chatId === chatId && origin.turnMessageIds.includes(messageId);
}

const COMMIT_LISTED_FILES = 15;

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > limit
    ? `${collapsed.slice(0, limit - 1)}…`
    : collapsed;
}

/**
 * Commit message for a turn in an isolated workspace. The subject stays the
 * chat summary (what the version list shows). The body records the changed
 * files, checks, and trailers that link the commit to its chat and turn.
 * Integration status is stored on the chat's workspace row.
 */
export function buildIsolatedTurnCommitMessage({
  summary,
  changedFiles,
  chatId,
  messageId,
  branch,
  targetBranch,
  preCommitRan,
  preCommitPassed,
  preCommitSawFinalEdits = true,
  committedInTurn = false,
}: {
  summary?: string;
  changedFiles: readonly string[];
  /** The turn's edits were committed during the turn, not by this commit. */
  committedInTurn?: boolean;
  chatId: number;
  messageId: number;
  branch: string;
  targetBranch: string;
  preCommitRan: boolean;
  preCommitPassed?: boolean;
  /** False when files changed after the last pre-commit run. */
  preCommitSawFinalEdits?: boolean;
}): string {
  const subject = oneLine(
    summary ||
      (committedInTurn
        ? "(changes committed during this turn)"
        : `(${changedFiles.length} files changed)`),
    120,
  );
  // Each path on one line: a file name containing a newline must not be
  // able to add a `Dyad-*` trailer that version history would trust.
  const listed = changedFiles
    .slice(0, COMMIT_LISTED_FILES)
    .map((file) => oneLine(file, 200))
    .join(", ");
  const more =
    changedFiles.length > COMMIT_LISTED_FILES
      ? ` and ${changedFiles.length - COMMIT_LISTED_FILES} more`
      : "";
  const mergeCheck = `Dyad checks the combined code before merging into ${targetBranch}.`;
  const checks = !preCommitRan
    ? `not run during this turn; ${mergeCheck}`
    : !preCommitSawFinalEdits
      ? `pre-commit checks last ran before this turn's final edits; ${mergeCheck}`
      : preCommitPassed
        ? "pre-commit checks passed in this workspace."
        : "pre-commit checks did not pass in this workspace.";
  return [
    subject,
    "",
    `Changed: ${
      committedInTurn
        ? "committed during this turn"
        : changedFiles.length > 0
          ? `${listed}${more}`
          : "no files"
    }`,
    `Checks: ${checks}`,
    "",
    `Dyad-Chat: ${chatId}`,
    `Dyad-Turn: ${messageId}`,
    `Dyad-Workspace: ${branch}`,
  ].join("\n");
}
