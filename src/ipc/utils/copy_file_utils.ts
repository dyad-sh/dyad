import fs from "node:fs";
import path from "node:path";
import log from "electron-log";
import { assertMutationPathAllowed, safeJoin } from "./path_utils";
import { gitAdd } from "./git_utils";
import {
  DYAD_MEDIA_DIR_NAME,
  isWithinDyadMediaDir,
  resolveAttachmentLogicalPath,
} from "./media_path_utils";
import { readAppResource } from "../services/app_operation_coordinator";
import { runWorkspaceScopedOperation } from "../services/workspace_coordination";
import { deploySupabaseFunction } from "../../supabase_admin/supabase_management_client";
import {
  isServerFunction,
  isSharedServerModule,
  extractFunctionNameFromPath,
} from "../../supabase_admin/supabase_utils";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { db } from "@/db";
import { apps } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getDyadAppPath } from "@/paths/paths";

const logger = log.scope("copy_file_utils");

export interface CopyFileResult {
  /** Whether the destination is a shared server module */
  sharedModuleChanged: boolean;
  /** Function deploy skipped because a shared server module changed first */
  skippedFunctionDeploy?: string;
  /** Error from Supabase function deployment, if any */
  deployError?: unknown;
}

/**
 * Copy a file within a Dyad app, with security validation, git staging,
 * and optional Supabase function deployment.
 *
 * @throws Error if an absolute source path is outside the app's .dyad/media directory.
 *   Relative paths are resolved within the app root (consistent with write_file access).
 * @throws Error if the source file does not exist
 */
export async function executeCopyFile({
  from,
  to,
  appId,
  workspace,
  isSharedModulesChanged,
  allowDeploySideEffects,
  signal,
}: {
  from: string;
  to: string;
  appId: number;
  /**
   * The isolated workspace the copy writes into. Media and attachments
   * resolve from the app's original folder, where they are stored, and then
   * from the workspace's own copy, which also holds media this turn made.
   */
  workspace?: {
    appPath: string;
    mediaAppPath: string;
    coordinationKey: number;
  };
  isSharedModulesChanged?: boolean;
  allowDeploySideEffects?: boolean;
  signal?: AbortSignal;
}): Promise<CopyFileResult> {
  const normalizedSource = from.replaceAll("\\", "/");
  const readsMedia =
    from.startsWith("attachments:") ||
    path.isAbsolute(from) ||
    normalizedSource === DYAD_MEDIA_DIR_NAME ||
    normalizedSource.startsWith(`${DYAD_MEDIA_DIR_NAME}/`);
  const result = await runWorkspaceScopedOperation(
    {
      appId,
      workspaceKey: workspace?.coordinationKey,
      operation: "copy-app-file",
      appResources: [
        readAppResource("app-path"),
        readAppResource("provider"),
        ...(readsMedia ? [readAppResource("media")] : []),
      ],
      workspaceResources: ["repository"],
      // No signal here: Build mode applies the rest of a response's file
      // mutations after Stop, so cancelling only the copy would leave the
      // response half-applied. Cancellation applies to the deploy below.
    },
    async () => {
      const app = await db.query.apps.findFirst({
        where: eq(apps.id, appId),
      });
      if (!app) {
        throw new DyadError("App not found", DyadErrorKind.NotFound);
      }
      const appPath = workspace?.appPath ?? getDyadAppPath(app.path);
      const { supabaseProjectId, supabaseOrganizationSlug } = app;
      // Media and attachments live with the app's original folder even when
      // the copy targets an isolated workspace. Other tools can also create
      // files directly in the workspace's media folder during the turn.
      const mediaRoots = workspace
        ? [workspace.mediaAppPath, workspace.appPath]
        : [appPath];

      // Resolve the source path: allow both .dyad/media paths and app-relative paths
      let fromFullPath: string;
      let sourceRoot = appPath;
      if (from.startsWith("attachments:")) {
        let attachment = null;
        for (const root of mediaRoots) {
          attachment = await resolveAttachmentLogicalPath(root, from);
          if (attachment) {
            sourceRoot = root;
            break;
          }
        }
        if (!attachment) {
          throw new DyadError(
            `Attachment does not exist: ${from}`,
            DyadErrorKind.NotFound,
          );
        }
        fromFullPath = attachment.filePath;
      } else if (path.isAbsolute(from)) {
        // Security: only allow absolute paths within the app's .dyad/media directory
        const root = mediaRoots.find((candidate) =>
          isWithinDyadMediaDir(from, candidate),
        );
        if (!root) {
          throw new Error(
            `Absolute source paths are only allowed within the .dyad/media directory`,
          );
        }
        sourceRoot = root;
        fromFullPath = path.resolve(from);
      } else if (readsMedia) {
        sourceRoot =
          mediaRoots.find((root) => fs.existsSync(safeJoin(root, from))) ??
          mediaRoots[0];
        fromFullPath = safeJoin(sourceRoot, from);
      } else {
        fromFullPath = safeJoin(sourceRoot, from);
      }

      const operationPath = await assertMutationPathAllowed({
        appPath,
        relativePath: to,
      });
      const toFullPath = safeJoin(appPath, operationPath);

      if (!fs.existsSync(fromFullPath)) {
        throw new DyadError(
          `Source file does not exist: ${from}`,
          DyadErrorKind.NotFound,
        );
      }

      // Security: resolve symlinks and re-validate that paths remain within bounds.
      // path.resolve() does not follow symlinks, so an attacker could place a
      // symlink inside the allowed directory that points outside it.
      const realFromPath = fs.realpathSync(fromFullPath);
      const resolvedAppPath = fs.realpathSync(sourceRoot);
      if (
        path.isAbsolute(from) &&
        !isWithinDyadMediaDir(realFromPath, resolvedAppPath)
      ) {
        throw new Error(
          `Source path resolves to a location outside the .dyad/media directory (possible symlink traversal)`,
        );
      }
      if (
        !path.isAbsolute(from) &&
        !realFromPath.startsWith(resolvedAppPath + path.sep) &&
        realFromPath !== resolvedAppPath
      ) {
        throw new Error(
          `Source path resolves to a location outside the app directory (possible symlink traversal)`,
        );
      }

      // Track if this involves shared modules
      const sharedModuleChanged = isSharedServerModule(operationPath);

      // Ensure destination directory exists
      const dirPath = path.dirname(toFullPath);
      fs.mkdirSync(dirPath, { recursive: true });

      // Copy the file (do not follow symlinks at destination)
      fs.copyFileSync(fromFullPath, toFullPath);
      logger.log(`Successfully copied file: ${fromFullPath} -> ${toFullPath}`);

      // Add to git
      await gitAdd({ path: appPath, filepath: operationPath });

      // Deploy Supabase function if applicable
      const effectiveSharedModulesChanged =
        isSharedModulesChanged || sharedModuleChanged;
      let deployRequest:
        | Parameters<typeof deploySupabaseFunction>[0]
        | undefined;
      let skippedFunctionDeploy: string | undefined;
      if (supabaseProjectId && isServerFunction(operationPath)) {
        const functionName = extractFunctionNameFromPath(operationPath);
        if (
          !effectiveSharedModulesChanged &&
          allowDeploySideEffects !== false
        ) {
          deployRequest = {
            appId,
            supabaseProjectId,
            functionName,
            appPath,
            // Captures the copy from the chat's worktree, not the app's folder.
            workspaceKey: workspace?.coordinationKey,
            organizationSlug: supabaseOrganizationSlug ?? null,
            signal,
          };
        } else {
          skippedFunctionDeploy = functionName;
        }
      }

      return {
        sharedModuleChanged,
        skippedFunctionDeploy,
        deployRequest,
      };
    },
  );
  const { deployRequest, ...publicResult } = result;
  if (!deployRequest) return publicResult;
  try {
    await deploySupabaseFunction(deployRequest);
    return publicResult;
  } catch (deployError) {
    logger.error("Failed to deploy Supabase function after copy:", deployError);
    return { ...publicResult, deployError };
  }
}
