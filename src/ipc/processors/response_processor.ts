import { db } from "../../db";
import { chats, messages } from "../../db/schema";
import { and, eq } from "drizzle-orm";
import fs from "node:fs";
import { getDyadAppPath } from "../../paths/paths";
import path from "node:path";
import {
  assertNotProjectRootPath,
  lstatIfExists,
  prepareDeletePath,
  PreparedDeletePath,
  safeJoin,
} from "../utils/path_utils";

import log from "electron-log";
import { reportFsFailure } from "../utils/fs_failure_telemetry";
import {
  executeAddDependency,
  ExecuteAddDependencyError,
} from "./executeAddDependency";
import {
  deleteSupabaseFunction,
  deploySupabaseFunction,
  executeSupabaseSql,
} from "../../supabase_admin/supabase_management_client";
import {
  isServerFunction,
  isSharedServerModule,
  deployAffectedSupabaseFunctions,
  extractFunctionNameFromPath,
} from "../../supabase_admin/supabase_utils";
import {
  isSupabaseFunctionSyncSkipped,
  SupabaseFunctionsUnsupportedError,
} from "../../supabase_admin/supabase_function_sync_skip";
import { UserSettings } from "../../lib/schemas";
import {
  gitCommit,
  gitAdd,
  gitRemove,
  gitAddAll,
  getGitUncommittedFiles,
  hasStagedChanges,
} from "../utils/git_utils";
import { isMergeInProgress } from "../utils/git_worktree_utils";
import { readSettings } from "@/main/settings";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { writeMigrationFile } from "../utils/file_utils";
import {
  getDyadWriteTags,
  getDyadRenameTags,
  getDyadDeleteTags,
  getDyadAddDependencyTags,
  getDyadExecuteSqlTags,
  getDyadSearchReplaceTags,
  getDyadCopyTags,
} from "../utils/dyad_tag_parser";
import { applySearchReplace } from "../../pro/main/ipc/processors/search_replace_processor";
import { storeDbTimestampAtCurrentVersion } from "../utils/neon_timestamp_utils";
import { executeNeonSql } from "../../neon_admin/neon_context";
import { executeCopyFile } from "../utils/copy_file_utils";
import { escapeXmlAttr, escapeXmlContent } from "../../../shared/xmlEscape";
import { queueCloudSandboxSnapshotSync } from "../utils/cloud_sandbox_provider";
import { doesSqlMutateSchema } from "@/lib/sqlSchemaMutation";
const readFile = fs.promises.readFile;
const logger = log.scope("response_processor");

interface Output {
  message: string;
  error: unknown;
}

function formatOutputError(error: unknown): string {
  if (error instanceof ExecuteAddDependencyError) {
    return error.displayDetails;
  }

  return error instanceof Error ? error.toString() : String(error);
}

function formatSkippedActionSummary(fullResponse: string): string {
  const counts: Array<[number, string, string]> = [
    [getDyadWriteTags(fullResponse).length, "write", "writes"],
    [getDyadRenameTags(fullResponse).length, "rename", "renames"],
    [getDyadDeleteTags(fullResponse).length, "delete", "deletes"],
    [
      getDyadAddDependencyTags(fullResponse).length,
      "dependency install",
      "dependency installs",
    ],
    [getDyadExecuteSqlTags(fullResponse).length, "SQL query", "SQL queries"],
    [
      getDyadSearchReplaceTags(fullResponse).length,
      "search-replace",
      "search-replaces",
    ],
    [getDyadCopyTags(fullResponse).length, "copy", "copies"],
  ];

  return counts
    .filter(([count]) => count > 0)
    .map(
      ([count, singular, plural]) =>
        `${count} ${count === 1 ? singular : plural}`,
    )
    .join(", ");
}

export async function dryRunSearchReplace({
  fullResponse,
  appPath,
}: {
  fullResponse: string;
  appPath: string;
}) {
  const issues: { filePath: string; error: string }[] = [];
  const dyadSearchReplaceTags = getDyadSearchReplaceTags(fullResponse);
  for (const tag of dyadSearchReplaceTags) {
    const filePath = tag.path;
    const fullFilePath = safeJoin(appPath, filePath);
    try {
      if (!fs.existsSync(fullFilePath)) {
        issues.push({
          filePath,
          error: `Search-replace target file does not exist: ${filePath}`,
        });
        continue;
      }

      const original = await readFile(fullFilePath, "utf8");
      const result = applySearchReplace(original, tag.content);
      if (!result.success || typeof result.content !== "string") {
        issues.push({
          filePath,
          error:
            "Unable to apply search-replace to file because: " + result.error,
        });
        logger.warn(
          `Unable to apply search-replace to file ${filePath} because: ${result.error}. Original content:\n${original}\n Diff content:\n${tag.content}`,
        );
        continue;
      }
    } catch (error) {
      issues.push({
        filePath,
        error: error?.toString() ?? "Unknown error",
      });
    }
  }
  return issues;
}

export async function processFullResponseActions(
  fullResponse: string,
  chatId: number,
  {
    chatSummary,
    messageId,
    signal,
    workspaceAppPath,
    workspaceCoordinationKey,
  }: {
    chatSummary: string | undefined;
    messageId: number;
    signal?: AbortSignal;
    /**
     * The chat's isolated workspace when the changes belong there. Omitted,
     * they apply to the app's original folder.
     */
    workspaceAppPath?: string;
    /** Coordination key of that workspace (for file copies into it). */
    workspaceCoordinationKey?: number;
  },
): Promise<{
  updatedFiles?: boolean;
  error?: string;
  extraFiles?: string[];
  extraFilesError?: string;
  warningMessages?: string[];
}> {
  logger.log("processFullResponseActions for chatId", chatId);
  // Get the app associated with the chat
  const chatWithApp = await db.query.chats.findFirst({
    where: eq(chats.id, chatId),
    with: {
      app: true,
    },
  });
  if (!chatWithApp || !chatWithApp.app) {
    logger.error(`No app found for chat ID: ${chatId}`);
    return {};
  }

  const appPath = workspaceAppPath ?? getDyadAppPath(chatWithApp.app.path);
  // Edge-function deploys capture the worktree's files, not the app folder's.
  const supabaseWorkspaceKey =
    workspaceAppPath === undefined ? undefined : workspaceCoordinationKey;
  // Links an isolated workspace's commits to their chat and turn; the
  // workspace's work reaches the target branch as one squash.
  const withCommitTrailers = (subject: string) =>
    workspaceAppPath
      ? `${subject}\n\nDyad-Chat: ${chatId}\nDyad-Turn: ${messageId}`
      : subject;
  const dyadDeletePaths = getDyadDeleteTags(fullResponse);
  let preparedDeletePaths: PreparedDeletePath[];
  try {
    // Perform the lexical pass across the entire batch first so a later root
    // alias cannot cause even read-only filesystem work for an earlier path.
    for (const filePath of dyadDeletePaths) {
      assertNotProjectRootPath(appPath, filePath);
    }
    preparedDeletePaths = await Promise.all(
      dyadDeletePaths.map((filePath) => prepareDeletePath(appPath, filePath)),
    );
  } catch (error) {
    logger.error("Refusing unsafe delete response:", error);
    reportFsFailure("apply_edits", error, { appPath });
    const message = error instanceof Error ? error.message : String(error);
    const skippedActions = formatSkippedActionSummary(fullResponse);
    return {
      error: `${message} No actions from this response were applied. Skipped: ${skippedActions}.`,
    };
  }

  if (
    chatWithApp.app.neonProjectId &&
    (chatWithApp.app.neonActiveBranchId ||
      chatWithApp.app.neonDevelopmentBranchId)
  ) {
    try {
      await storeDbTimestampAtCurrentVersion({
        appId: chatWithApp.app.id,
        appPath,
      });
    } catch (error) {
      logger.error("Error creating Neon branch at current version:", error);
      throw new DyadError(
        "Could not create Neon branch; database versioning functionality is not working: " +
          error,
        DyadErrorKind.External,
      );
    }
  }

  const settings: UserSettings = readSettings();
  const writtenFiles: string[] = [];
  const renamedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const processedDeletePaths: string[] = [];
  let hasChanges = false;
  // Track if any shared modules were modified
  let sharedModulesChanged = false;
  const changedSharedModulePaths: string[] = [];
  const pendingFunctionDeploys: string[] = [];

  const warnings: Output[] = [];
  const errors: Output[] = [];
  // A deploy/delete that was deferred until a recording ends, or that this
  // project does not support, is not a failure; report it once as a warning.
  let reportedSkippedSupabaseSync = false;
  const reportSupabaseFailure = (
    output: Output,
    severity: "error" | "warning" = "error",
  ) => {
    if (!isSupabaseFunctionSyncSkipped(output.error)) {
      (severity === "error" ? errors : warnings).push(output);
      return;
    }
    if (reportedSkippedSupabaseSync) return;
    reportedSkippedSupabaseSync = true;
    warnings.push({
      message:
        output.error instanceof SupabaseFunctionsUnsupportedError
          ? "Supabase function changes were not deployed"
          : "Supabase function changes will deploy after the recording ends",
      error: output.error,
    });
  };
  const warningMessages: string[] = [];

  try {
    // Extract all tags
    const dyadWriteTags = getDyadWriteTags(fullResponse);
    const dyadRenameTags = getDyadRenameTags(fullResponse);
    const dyadAddDependencyPackages = getDyadAddDependencyTags(fullResponse);
    let installedOrUpdatedDependencyPackages: string[] = [];
    const hasDbProvider =
      chatWithApp.app.supabaseProjectId || chatWithApp.app.neonProjectId;
    const dyadExecuteSqlQueries = hasDbProvider
      ? getDyadExecuteSqlTags(fullResponse)
      : [];

    const message = await db.query.messages.findFirst({
      where: and(
        eq(messages.id, messageId),
        eq(messages.role, "assistant"),
        eq(messages.chatId, chatId),
      ),
    });

    if (!message) {
      logger.error(`No message found for ID: ${messageId}`);
      return {};
    }

    // Handle SQL execution tags
    if (dyadExecuteSqlQueries.length > 0) {
      for (const query of dyadExecuteSqlQueries) {
        try {
          if (chatWithApp.app.neonProjectId) {
            // Route to Neon executor
            const branchId =
              chatWithApp.app.neonActiveBranchId ??
              chatWithApp.app.neonDevelopmentBranchId;
            if (!branchId) {
              throw new DyadError(
                "No active Neon branch found for SQL execution. Please select a branch in the Neon integration settings.",
                DyadErrorKind.Precondition,
              );
            }
            try {
              await executeNeonSql({
                projectId: chatWithApp.app.neonProjectId,
                branchId,
                query: query.content,
              });
            } catch (neonError) {
              const errorMsg =
                neonError instanceof Error
                  ? neonError.message
                  : String(neonError);
              // These substrings come from @neondatabase/serverless wrapping
              // Postgres auth errors. If the client library ever exposes
              // structured error codes, prefer those over message matching.
              if (
                errorMsg.includes("password authentication failed") ||
                errorMsg.includes("authentication failed") ||
                errorMsg.includes("access token")
              ) {
                throw new DyadError(
                  `Neon authentication failed. Please reconnect your Neon account in the integration settings. Details: ${errorMsg}`,
                  DyadErrorKind.Auth,
                );
              }
              throw new DyadError(
                `Neon SQL query failed: ${errorMsg}`,
                DyadErrorKind.External,
              );
            }
          } else if (chatWithApp.app.supabaseProjectId) {
            // Route to Supabase executor
            await executeSupabaseSql({
              supabaseProjectId: chatWithApp.app.supabaseProjectId,
              query: query.content,
              organizationSlug:
                chatWithApp.app.supabaseOrganizationSlug ?? null,
            });

            // Only write migration file if SQL execution succeeded
            if (
              settings.enableSupabaseWriteSqlMigration &&
              doesSqlMutateSchema(query.content)
            ) {
              try {
                const migrationFilePath = await writeMigrationFile(
                  appPath,
                  query.content,
                  query.description,
                );
                writtenFiles.push(migrationFilePath);
              } catch (error) {
                errors.push({
                  message: `Failed to write SQL migration file for: ${query.description}`,
                  error: error,
                });
              }
            }
          }
        } catch (error) {
          errors.push({
            message: `Failed to execute SQL query: ${query.content}`,
            error: error,
          });
        }
      }
      logger.log(`Executed ${dyadExecuteSqlQueries.length} SQL queries`);
    }

    // TODO: Handle add dependency tags
    if (dyadAddDependencyPackages.length > 0) {
      try {
        const addDependencyResult = await executeAddDependency({
          packages: dyadAddDependencyPackages,
          message: message,
          appPath,
        });
        warningMessages.push(...addDependencyResult.warningMessages);
        installedOrUpdatedDependencyPackages = dyadAddDependencyPackages;
      } catch (error) {
        if (error instanceof ExecuteAddDependencyError) {
          warningMessages.push(...error.warningMessages);
          installedOrUpdatedDependencyPackages = error.completedPackages;
          errors.push({
            message:
              error.completedPackages.length > 0
                ? `Partially installed or updated dependencies: ${error.completedPackages.join(", ")}. ${error.displaySummary}`
                : `Failed to add dependencies: ${dyadAddDependencyPackages.join(", ")}. ${error.displaySummary}`,
            error: error.displayDetails,
          });
        } else {
          errors.push({
            message: `Failed to add dependencies: ${dyadAddDependencyPackages.join(", ")}`,
            error: error,
          });
        }
      }
      if (installedOrUpdatedDependencyPackages.length > 0) {
        writtenFiles.push("package.json");
        const pnpmFilename = "pnpm-lock.yaml";
        if (fs.existsSync(safeJoin(appPath, pnpmFilename))) {
          writtenFiles.push(pnpmFilename);
        }
        const packageLockFilename = "package-lock.json";
        if (fs.existsSync(safeJoin(appPath, packageLockFilename))) {
          writtenFiles.push(packageLockFilename);
        }
      }
    }

    //////////////////////
    // File operations //
    // Do it in this order:
    // 1. Deletes
    // 2. Renames
    // 3. Writes
    //
    // Why?
    // - Deleting first avoids path conflicts before the other operations.
    // - LLMs like to rename and then edit the same file.
    //////////////////////

    // Process all file deletions
    for (const preparedDeletePath of preparedDeletePaths) {
      // Revalidate as a best-effort check after the batch preflight. A narrow
      // TOCTOU window remains before the userspace unlink/rmdir call.
      const { relativePath: filePath, fullPath: fullFilePath } =
        await prepareDeletePath(appPath, preparedDeletePath.relativePath);
      processedDeletePaths.push(filePath);

      // Track if this is a shared module
      if (isSharedServerModule(filePath)) {
        sharedModulesChanged = true;
        changedSharedModulePaths.push(filePath);
      }

      // Delete the file if it exists
      const targetStat = lstatIfExists(fullFilePath);
      if (targetStat) {
        if (targetStat.isDirectory()) {
          fs.rmdirSync(fullFilePath, { recursive: true });
        } else {
          fs.unlinkSync(fullFilePath);
        }
        logger.log(`Successfully deleted file: ${fullFilePath}`);
        deletedFiles.push(filePath);

        // Remove the file from git
        try {
          await gitRemove({ path: appPath, filepath: filePath });
        } catch (error) {
          logger.warn(`Failed to git remove deleted file ${filePath}:`, error);
          // Continue even if remove fails as the file was still deleted
        }
      } else {
        logger.warn(`File to delete does not exist: ${fullFilePath}`);
      }
      // Only delete individual functions, not shared modules
      if (isServerFunction(filePath)) {
        try {
          await deleteSupabaseFunction({
            appId: chatWithApp.app.id,
            signal,
            supabaseProjectId: chatWithApp.app.supabaseProjectId!,
            functionName: extractFunctionNameFromPath(filePath),
            appPath,
            workspaceKey: supabaseWorkspaceKey,
            organizationSlug: chatWithApp.app.supabaseOrganizationSlug ?? null,
          });
        } catch (error) {
          reportSupabaseFailure({
            message: `Failed to delete Supabase function: ${filePath}`,
            error: error,
          });
        }
      }
    }

    // Process all file renames
    for (const tag of dyadRenameTags) {
      const fromPath = safeJoin(appPath, tag.from);
      const toPath = safeJoin(appPath, tag.to);

      // Track if this involves shared modules
      if (isSharedServerModule(tag.from) || isSharedServerModule(tag.to)) {
        sharedModulesChanged = true;
        if (isSharedServerModule(tag.from)) {
          changedSharedModulePaths.push(tag.from);
        }
        if (isSharedServerModule(tag.to)) {
          changedSharedModulePaths.push(tag.to);
        }
      }

      // Ensure target directory exists
      const dirPath = path.dirname(toPath);
      fs.mkdirSync(dirPath, { recursive: true });

      // Rename the file
      if (fs.existsSync(fromPath)) {
        fs.renameSync(fromPath, toPath);
        logger.log(`Successfully renamed file: ${fromPath} -> ${toPath}`);
        renamedFiles.push(tag.to);

        // Add the new file and remove the old one from git
        await gitAdd({ path: appPath, filepath: tag.to });
        try {
          await gitRemove({ path: appPath, filepath: tag.from });
        } catch (error) {
          logger.warn(`Failed to git remove old file ${tag.from}:`, error);
          // Continue even if remove fails as the file was still renamed
        }
      } else {
        logger.warn(`Source file for rename does not exist: ${fromPath}`);
      }
      // Only handle individual functions, not shared modules
      if (isServerFunction(tag.from)) {
        try {
          await deleteSupabaseFunction({
            appId: chatWithApp.app.id,
            signal,
            supabaseProjectId: chatWithApp.app.supabaseProjectId!,
            functionName: extractFunctionNameFromPath(tag.from),
            appPath,
            workspaceKey: supabaseWorkspaceKey,
            organizationSlug: chatWithApp.app.supabaseOrganizationSlug ?? null,
          });
        } catch (error) {
          reportSupabaseFailure(
            {
              message: `Failed to delete Supabase function: ${tag.from} as part of renaming ${tag.from} to ${tag.to}`,
              error: error,
            },
            "warning",
          );
        }
      }
      // Deploy renamed function (skip if shared modules changed - will be handled later)
      if (chatWithApp.app.supabaseProjectId && isServerFunction(tag.to)) {
        const functionName = extractFunctionNameFromPath(tag.to);
        if (!sharedModulesChanged) {
          try {
            await deploySupabaseFunction({
              appId: chatWithApp.app.id,
              signal,
              supabaseProjectId: chatWithApp.app.supabaseProjectId!,
              functionName,
              appPath,
              workspaceKey: supabaseWorkspaceKey,
              organizationSlug:
                chatWithApp.app.supabaseOrganizationSlug ?? null,
            });
          } catch (error) {
            reportSupabaseFailure({
              message: `Failed to deploy Supabase function: ${tag.to} as part of renaming ${tag.from} to ${tag.to}`,
              error: error,
            });
          }
        } else {
          pendingFunctionDeploys.push(functionName);
        }
      }
    }

    // Process all search-replace edits
    const dyadSearchReplaceTags = getDyadSearchReplaceTags(fullResponse);
    for (const tag of dyadSearchReplaceTags) {
      const filePath = tag.path;
      const fullFilePath = safeJoin(appPath, filePath);

      // Track if this is a shared module
      if (isSharedServerModule(filePath)) {
        sharedModulesChanged = true;
        changedSharedModulePaths.push(filePath);
      }

      try {
        if (!fs.existsSync(fullFilePath)) {
          // Do not show warning to user because we already attempt to do a <dyad-write> tag to fix it.
          logger.warn(`Search-replace target file does not exist: ${filePath}`);
          continue;
        }
        const original = await readFile(fullFilePath, "utf8");
        const result = applySearchReplace(original, tag.content);
        if (!result.success || typeof result.content !== "string") {
          // Do not show warning to user because we already attempt to do a <dyad-write> and/or a subsequent <dyad-search-replace> tag to fix it.
          logger.warn(
            `Failed to apply search-replace to ${filePath}: ${result.error ?? "unknown"}`,
          );
          continue;
        }
        // Write modified content
        fs.writeFileSync(fullFilePath, result.content);
        writtenFiles.push(filePath);

        // If server function (not shared), redeploy (skip if shared modules changed)
        if (chatWithApp.app.supabaseProjectId && isServerFunction(filePath)) {
          const functionName = extractFunctionNameFromPath(filePath);
          if (!sharedModulesChanged) {
            try {
              await deploySupabaseFunction({
                appId: chatWithApp.app.id,
                signal,
                supabaseProjectId: chatWithApp.app.supabaseProjectId!,
                functionName,
                appPath,
                workspaceKey: supabaseWorkspaceKey,
                organizationSlug:
                  chatWithApp.app.supabaseOrganizationSlug ?? null,
              });
            } catch (error) {
              reportSupabaseFailure({
                message: `Failed to deploy Supabase function after search-replace: ${filePath}`,
                error: error,
              });
            }
          } else {
            pendingFunctionDeploys.push(functionName);
          }
        }
      } catch (error) {
        reportFsFailure("apply_edits", error, { appPath });
        errors.push({
          message: `Error applying search-replace to ${filePath}`,
          error: error,
        });
      }
    }

    // Process all file copies
    const dyadCopyTags = getDyadCopyTags(fullResponse);
    for (const tag of dyadCopyTags) {
      try {
        const result = await executeCopyFile({
          from: tag.from,
          to: tag.to,
          appId: chatWithApp.app.id,
          // Into the chat's workspace; media stays in the app's own folder.
          workspace:
            workspaceAppPath && workspaceCoordinationKey !== undefined
              ? {
                  appPath: workspaceAppPath,
                  mediaAppPath: getDyadAppPath(chatWithApp.app.path),
                  coordinationKey: workspaceCoordinationKey,
                }
              : undefined,
          signal,
          isSharedModulesChanged: sharedModulesChanged,
        });

        writtenFiles.push(tag.to);

        if (result.sharedModuleChanged) {
          sharedModulesChanged = true;
          changedSharedModulePaths.push(tag.to);
        }

        if (result.skippedFunctionDeploy) {
          pendingFunctionDeploys.push(result.skippedFunctionDeploy);
        }

        if (result.deployError) {
          reportSupabaseFailure({
            message: `Failed to deploy Supabase function after copy: ${tag.to}`,
            error: result.deployError,
          });
        }
      } catch (error) {
        reportFsFailure("apply_edits", error, { appPath });
        errors.push({
          message: `Failed to copy ${tag.from} to ${tag.to}`,
          error: error,
        });
      }
    }

    // Process all file writes
    for (const tag of dyadWriteTags) {
      const filePath = tag.path;
      const content = tag.content;
      const fullFilePath = safeJoin(appPath, filePath);

      // Track if this is a shared module
      if (isSharedServerModule(filePath)) {
        sharedModulesChanged = true;
        changedSharedModulePaths.push(filePath);
      }

      // Ensure directory exists
      const dirPath = path.dirname(fullFilePath);
      fs.mkdirSync(dirPath, { recursive: true });

      // Write file content
      fs.writeFileSync(fullFilePath, content);
      logger.log(`Successfully wrote file: ${fullFilePath}`);
      writtenFiles.push(filePath);
      // Deploy individual function (skip if shared modules changed - will be handled later)
      if (
        chatWithApp.app.supabaseProjectId &&
        isServerFunction(filePath) &&
        typeof content === "string"
      ) {
        const functionName = extractFunctionNameFromPath(filePath);
        if (!sharedModulesChanged) {
          try {
            await deploySupabaseFunction({
              appId: chatWithApp.app.id,
              signal,
              supabaseProjectId: chatWithApp.app.supabaseProjectId!,
              functionName,
              appPath,
              workspaceKey: supabaseWorkspaceKey,
              organizationSlug:
                chatWithApp.app.supabaseOrganizationSlug ?? null,
            });
          } catch (error) {
            reportSupabaseFailure({
              message: `Failed to deploy Supabase function: ${filePath}`,
              error: error,
            });
          }
        } else {
          pendingFunctionDeploys.push(functionName);
        }
      }
    }

    // If shared modules changed, redeploy affected functions or safely fall back.
    if (
      chatWithApp.app.supabaseProjectId &&
      (sharedModulesChanged || pendingFunctionDeploys.length > 0)
    ) {
      try {
        const settings = readSettings();
        const deployErrors = await deployAffectedSupabaseFunctions({
          appId: chatWithApp.app.id,
          signal,
          appPath,
          workspaceKey: supabaseWorkspaceKey,
          supabaseProjectId: chatWithApp.app.supabaseProjectId,
          supabaseOrganizationSlug:
            chatWithApp.app.supabaseOrganizationSlug ?? null,
          skipPruneEdgeFunctions: settings.skipPruneEdgeFunctions ?? false,
          sharedModulesChanged,
          changedSharedModulePaths,
          pendingFunctionDeploys,
        });

        if (deployErrors.length > 0) {
          for (const err of deployErrors) {
            errors.push({
              message:
                "Failed to deploy Supabase function after shared module change",
              error: err,
            });
          }
        }
      } catch (error) {
        reportSupabaseFailure({
          message:
            "Failed to redeploy Supabase functions after shared module change",
          error: error,
        });
      }
    }

    // If we have any file changes, commit them all at once
    hasChanges =
      writtenFiles.length > 0 ||
      renamedFiles.length > 0 ||
      deletedFiles.length > 0 ||
      dyadAddDependencyPackages.length > 0;

    let uncommittedFiles: string[] = [];
    let extraFilesError: string | undefined;

    if (hasChanges) {
      // Stage all written files
      for (const file of writtenFiles) {
        await gitAdd({ path: appPath, filepath: file });
      }
      if (fs.existsSync(safeJoin(appPath, "pnpm-workspace.yaml"))) {
        await gitAdd({ path: appPath, filepath: "pnpm-workspace.yaml" });
      }

      // Create commit with details of all changes
      const changes = [];
      if (writtenFiles.length > 0)
        changes.push(`wrote ${writtenFiles.length} file(s)`);
      if (renamedFiles.length > 0)
        changes.push(`renamed ${renamedFiles.length} file(s)`);
      if (deletedFiles.length > 0)
        changes.push(`deleted ${deletedFiles.length} file(s)`);
      if (installedOrUpdatedDependencyPackages.length > 0)
        changes.push(
          `installed or updated ${installedOrUpdatedDependencyPackages.join(", ")} package(s)`,
        );
      if (dyadExecuteSqlQueries.length > 0)
        changes.push(`executed ${dyadExecuteSqlQueries.length} SQL queries`);

      const changeSummary = changes.join(", ");
      const trimmedChatSummary = chatSummary?.trim();
      const message = trimmedChatSummary
        ? changeSummary
          ? `${trimmedChatSummary} - ${changeSummary}`
          : trimmedChatSummary
        : changeSummary || "updated project files";

      // Verify there are actual staged changes before committing.
      // Files may be "written" with identical content (e.g. regenerated by the AI),
      // resulting in no actual git diff and causing "nothing to commit" errors.
      // We check staged changes specifically (not the entire working tree) to avoid
      // false positives from unrelated unstaged/untracked files.
      const staged = await hasStagedChanges({ path: appPath });
      if (!staged) {
        logger.log(
          "No actual git changes detected after staging (files may have been rewritten with identical content), skipping commit",
        );
        hasChanges = false;
      } else if (workspaceAppPath && isMergeInProgress(appPath)) {
        // The response resolves a merge of the target branch into the chat's
        // workspace. Dyad checks for leftover conflicts and completes the
        // merge after the turn, so the resolution stays staged.
        logger.log(
          "Merge in progress in the chat's workspace; leaving changes staged",
        );
      } else {
        // Use chat summary, if provided, or default for commit message
        let commitHash = await gitCommit({
          path: appPath,
          message: withCommitTrailers(message),
        });
        logger.log(`Successfully committed changes: ${changes.join(", ")}`);

        // Check for any uncommitted changes after the commit
        uncommittedFiles = await getGitUncommittedFiles({ path: appPath });

        if (uncommittedFiles.length > 0) {
          // Stage all changes
          await gitAddAll({ path: appPath });
          try {
            commitHash = await gitCommit({
              path: appPath,
              message: withCommitTrailers(
                message + " + extra files edited outside of Dyad",
              ),
              amend: true,
            });
            logger.log(
              `Amend commit with changes outside of dyad: ${uncommittedFiles.join(", ")}`,
            );
          } catch (error) {
            // Just log, but don't throw an error because the user can still
            // commit these changes outside of Dyad if needed.
            logger.error(
              `Failed to commit changes outside of dyad: ${uncommittedFiles.join(", ")}`,
            );
            extraFilesError = (error as any).toString();
          }
        }

        // Save the commit hash to the message
        await db
          .update(messages)
          .set({
            commitHash: commitHash,
          })
          .where(eq(messages.id, messageId));
      }
    }
    logger.log("mark as approved: hasChanges", hasChanges);
    // Update the message to approved
    await db
      .update(messages)
      .set({
        approvalState: "approved",
      })
      .where(eq(messages.id, messageId));

    // A workspace's changes reach the app's sandbox once they are merged.
    if (hasChanges && !workspaceAppPath) {
      queueCloudSandboxSnapshotSync({
        appId: chatWithApp.app.id,
        changedPaths: [...writtenFiles, ...renamedFiles],
        deletedPaths: [
          ...processedDeletePaths,
          ...dyadRenameTags.map((renameTag) => renameTag.from),
        ],
      });
    }

    return {
      updatedFiles: hasChanges,
      extraFiles: uncommittedFiles.length > 0 ? uncommittedFiles : undefined,
      extraFilesError,
      warningMessages:
        warningMessages.length > 0 ? [...new Set(warningMessages)] : undefined,
    };
  } catch (error: unknown) {
    logger.error("Error processing files:", error);
    reportFsFailure("apply_edits", error, { appPath });
    return {
      error: (error as any).toString(),
      warningMessages:
        warningMessages.length > 0 ? [...new Set(warningMessages)] : undefined,
    };
  } finally {
    const appendedContent = `
    ${warnings
      .map(
        (warning) =>
          `<dyad-output type="warning" message="${escapeXmlAttr(warning.message)}">${escapeXmlContent(formatOutputError(warning.error))}</dyad-output>`,
      )
      .join("\n")}
    ${errors
      .map(
        (error) =>
          `<dyad-output type="error" message="${escapeXmlAttr(error.message)}">${escapeXmlContent(formatOutputError(error.error))}</dyad-output>`,
      )
      .join("\n")}
    `;
    if (appendedContent.length > 0) {
      await db
        .update(messages)
        .set({
          content: fullResponse + "\n\n" + appendedContent,
        })
        .where(eq(messages.id, messageId));
    }
  }
}
