import fs from "node:fs";
import { z } from "zod";
import log from "electron-log";
import { ToolDefinition, AgentContext, escapeXmlAttr } from "./types";
import { lstatIfExists } from "@/ipc/utils/path_utils";
import { prepareAgentFileMutation } from "./agent_file_path";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { gitRemove } from "@/ipc/utils/git_utils";
import {
  deleteSupabaseFunction,
  deploySupabaseFunction,
} from "../../../../../../supabase_admin/supabase_management_client";
import {
  extractFunctionNameFromPath,
  isServerFunction,
  isSharedServerModule,
  supabaseFunctionEntryExists,
} from "../../../../../../supabase_admin/supabase_utils";
import { queueCloudSandboxSnapshotSync } from "@/ipc/utils/cloud_sandbox_provider";
import { getFileWriteKey, withLock } from "@/ipc/utils/lock_utils";
import { isSupabaseFunctionSyncSkipped } from "@/supabase_admin/supabase_function_sync_skip";

const logger = log.scope("delete_file");

const deleteFileSchema = z.object({
  path: z
    .string()
    .refine((value) => value.trim().length > 0, {
      message: "Path cannot be empty",
    })
    .describe("The file path to delete"),
});

export const deleteFileTool: ToolDefinition<z.infer<typeof deleteFileSchema>> =
  {
    name: "delete_file",
    description: "Delete a file from the codebase",
    inputSchema: deleteFileSchema,
    defaultConsent: "always",
    modifiesState: true,

    getConsentPreview: (args) => `Delete ${args.path}`,

    buildXml: (args, _isComplete) => {
      if (!args.path?.trim()) return undefined;
      return `<dyad-delete path="${escapeXmlAttr(args.path)}"></dyad-delete>`;
    },

    shouldTrackMutation: (_args, result) =>
      result.startsWith("Successfully deleted") ||
      result.startsWith("File deleted,"),

    execute: async (args, ctx: AgentContext) => {
      const {
        relativePath: operationPath,
        fullPath: fullFilePath,
        root,
        inApp,
      } = await prepareAgentFileMutation(ctx, args.path, "delete");

      let functionToReconcile: string | undefined;
      const didDelete = await withLock(
        await getFileWriteKey(fullFilePath),
        async () => {
          const currentStat = lstatIfExists(fullFilePath);
          if (currentStat) {
            // Track if this is a shared module
            if (inApp && isSharedServerModule(operationPath)) {
              ctx.isSharedModulesChanged = true;
              ctx.sharedServerModulePaths.push(operationPath);
              ctx.onSharedServerModuleChange?.(operationPath);
            }

            if (currentStat.isDirectory()) {
              if (!inApp) {
                throw new DyadError(
                  "Merge repair can delete individual files outside the app folder.",
                  DyadErrorKind.Precondition,
                );
              }
              fs.rmdirSync(fullFilePath, { recursive: true });
            } else {
              fs.unlinkSync(fullFilePath);
            }
            logger.log(`Successfully deleted file: ${fullFilePath}`);

            // Remove from git
            try {
              await gitRemove({ path: root, filepath: operationPath });
            } catch (error) {
              logger.warn(
                `Failed to git remove deleted file ${args.path}:`,
                error,
              );
            }

            if (
              inApp &&
              ctx.supabaseProjectId &&
              isServerFunction(operationPath)
            ) {
              const functionName = extractFunctionNameFromPath(operationPath);
              if (ctx.allowDeploySideEffects === false) {
                ctx.onDeferredFunctionDelete?.(functionName);
              } else {
                functionToReconcile = functionName;
              }
            }
          } else {
            logger.warn(`File to delete does not exist: ${fullFilePath}`);
          }

          if (currentStat && inApp) {
            queueCloudSandboxSnapshotSync({
              // Isolated workspace edits reach the app's sandbox once merged.
              appId: ctx.runtimeAppId ?? ctx.appId,
              deletedPaths: [operationPath],
            });
          }
          return currentStat !== null;
        },
      );

      if (!didDelete) {
        return `File ${args.path} did not exist, so nothing was deleted.`;
      }

      // Reconcile outside the file lock: deployment admission can queue behind
      // another chat's batch upload, and other writers of this path must not
      // wait for it.
      if (functionToReconcile && ctx.supabaseProjectId) {
        const functionName = functionToReconcile;
        try {
          if (await supabaseFunctionEntryExists(ctx.appPath, functionName)) {
            await deploySupabaseFunction({
              appId: ctx.appId,
              supabaseProjectId: ctx.supabaseProjectId,
              functionName,
              appPath: ctx.appPath,
              workspaceKey: ctx.workspaceCoordinationKey,
              organizationSlug: ctx.supabaseOrganizationSlug ?? null,
              signal: ctx.abortSignal,
            });
          } else {
            await deleteSupabaseFunction({
              appId: ctx.appId,
              supabaseProjectId: ctx.supabaseProjectId,
              functionName,
              appPath: ctx.appPath,
              workspaceKey: ctx.workspaceCoordinationKey,
              organizationSlug: ctx.supabaseOrganizationSlug ?? null,
              signal: ctx.abortSignal,
            });
          }
        } catch (error) {
          if (isSupabaseFunctionSyncSkipped(error)) {
            return `Successfully deleted ${args.path}. ${error.message}`;
          }
          return `File deleted, but failed to reconcile Supabase function: ${error}`;
        }
      }

      return `Successfully deleted ${args.path}`;
    },
  };
