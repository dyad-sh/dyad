import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import log from "electron-log";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { apps, chats } from "@/db/schema";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { getAllTemplates } from "../utils/template_utils";
import { localTemplatesData } from "../../shared/templates";
import { createTypedHandler } from "./base";
import { templateContracts } from "../types/templates";
import { getDyadAppPath } from "../../paths/paths";
import { appOperationCoordinator } from "../services/app_operation_coordinator";
import { runningApps, stopAppByInfo } from "../utils/process_manager";
import { createFromTemplate } from "./createFromTemplate";
import { ensureDyadGitignored } from "./gitignoreUtils";
import { slugifyAppFolderName } from "@/shared/app_names";
import { resolveUniqueFolderName } from "../utils/app_name_resolution";
import { getGitUncommittedFiles, gitCurrentBranch } from "../utils/git_utils";
import { gitService } from "../services/git_service";
import { settleE2eTestCleanupsForApp } from "../services/e2e_test_cleanup_queue";
import { chatWorkspaceService } from "../services/chat_workspace_service";
import {
  getWorkspaceForChat,
  listWorkspacesForApp,
  updateWorkspace,
} from "../services/chat_workspace_store";
import { workspaceRuntimeId } from "../../../shared/workspace_runtime_id";

const logger = log.scope("template_handlers");

const PRESERVED_TEMPLATE_PATHS = new Set([".git", ".dyad"]);

function shouldPreservePath(name: string): boolean {
  return PRESERVED_TEMPLATE_PATHS.has(name) || name.startsWith(".env");
}

function pathsEqualCaseInsensitive(left: string, right: string): boolean {
  return (
    path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase()
  );
}

async function clearAppDirectoryForTemplateSwap(appPath: string) {
  const entries = await fsPromises.readdir(appPath, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (shouldPreservePath(entry.name)) {
        return;
      }

      await fsPromises.rm(path.join(appPath, entry.name), {
        recursive: true,
        force: true,
      });
    }),
  );
}

async function allocateNewAppPath({
  appId,
  newName,
}: {
  appId: number;
  newName: string;
}): Promise<{ newSlug: string; newAbsPath: string }> {
  // Shared app-naming policy: lowercase slug plus collision suffix, probed
  // against the DB and filesystem. Excluding the app itself means a folder
  // that is already the canonical slug is returned unchanged (no path swap).
  const newSlug = await resolveUniqueFolderName(slugifyAppFolderName(newName), {
    excludeAppId: appId,
  });
  return { newSlug, newAbsPath: getDyadAppPath(newSlug) };
}

async function copyPreservedEntries({
  fromPath,
  toPath,
}: {
  fromPath: string;
  toPath: string;
}) {
  const entries = await fsPromises.readdir(fromPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!shouldPreservePath(entry.name)) continue;
    const target = path.join(toPath, entry.name);
    if (fs.existsSync(target)) {
      await fsPromises.rm(target, { recursive: true, force: true });
    }
    await fsPromises.cp(path.join(fromPath, entry.name), target, {
      recursive: true,
    });
  }
}

async function applyTemplateInPlace({
  appId,
  appPath,
  templateId,
}: {
  appId: number;
  appPath: string;
  templateId: string;
}): Promise<{ appWasStopped: boolean }> {
  const tempRoot = await fsPromises.mkdtemp(
    path.join(os.tmpdir(), "dyad-template-"),
  );
  const stagedTemplatePath = path.join(tempRoot, "app");

  let appWasStopped = false;
  try {
    try {
      await createFromTemplate({
        fullAppPath: stagedTemplatePath,
        templateId,
      });

      const appInfo = runningApps.get(appId);
      if (appInfo) {
        await stopAppByInfo(appId, appInfo);
        appWasStopped = true;
      }

      await clearAppDirectoryForTemplateSwap(appPath);
      await fsPromises.cp(stagedTemplatePath, appPath, {
        recursive: true,
        filter: (src, dest) => {
          const name = path.basename(src);
          if (
            shouldPreservePath(name) &&
            path.dirname(path.relative(stagedTemplatePath, src)) === "."
          ) {
            try {
              fs.lstatSync(dest);
              return false;
            } catch {
              return true;
            }
          }
          return true;
        },
      });
    } catch (error) {
      logger.error(
        `Failed to stage template ${templateId} for app ${appId} at ${appPath}:`,
        error,
      );
      if (appWasStopped) {
        throw new DyadError(
          `Failed to apply template "${templateId}". The dev server was stopped before the failure and will need to be started manually. (${
            error instanceof Error ? error.message : String(error)
          })`,
          DyadErrorKind.Unknown,
        );
      }
      throw error;
    }
  } finally {
    await fsPromises.rm(tempRoot, {
      recursive: true,
      force: true,
    });
  }

  return { appWasStopped };
}

export function registerTemplateHandlers() {
  createTypedHandler(templateContracts.getTemplates, async () => {
    try {
      const templates = await getAllTemplates();
      return templates;
    } catch (error) {
      logger.error("Error fetching templates:", error);
      return localTemplatesData;
    }
  });

  createTypedHandler(templateContracts.applyAppTemplate, async (_, params) => {
    const { appId, templateId, chatId } = params;

    // Mark the chats while still holding the app repository claim. A cleanup
    // queued ahead of the sync below can remove even an active checkout.
    // The template landed on the app's branch, so every chat targeting it
    // is behind, not only the approving one.
    const templateApplied = async (appPath: string) => {
      const branch = await gitCurrentBranch({ path: appPath });
      const behind = new Map(
        listWorkspacesForApp(appId)
          .filter((workspace) => branch && workspace.targetBranch === branch)
          .map((workspace) => [workspace.id, workspace]),
      );
      const own = chatId ? getWorkspaceForChat(chatId) : undefined;
      if (own?.appId === appId) behind.set(own.id, own);
      for (const workspace of behind.values()) {
        if (workspace.status === "active" || workspace.status === "dormant")
          updateWorkspace(workspace.id, { setupSyncPending: true });
      }
      return { applied: true, needsRestart: true };
    };

    const result = await appOperationCoordinator.run(
      {
        appId,
        operation: "apply-app-template",
        resources: ["app-path", "chat-content", "repository", "runtime"],
        // Replaces the codebase and restarts the dev server the recording is
        // capturing against, so refuse rather than queue behind the session.
        refuseWhenRecording: "apply a template",
      },
      async () => {
        const appRecord = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });

        if (!appRecord) {
          throw new DyadError("App not found", DyadErrorKind.NotFound);
        }

        const oldAbsPath = getDyadAppPath(appRecord.path);
        const uncommittedFiles = await getGitUncommittedFiles({
          path: oldAbsPath,
        });

        if (uncommittedFiles.length > 0) {
          throw new DyadError(
            "Cannot change templates after local modifications. Please commit or discard your changes first.",
            DyadErrorKind.Precondition,
          );
        }

        // For imported (absolute path) apps, fall back to the in-place flow —
        // the user picked that folder location intentionally.
        const useInPlace = path.isAbsolute(appRecord.path);

        let workingPath = oldAbsPath;
        let newSlug: string | null = null;
        let newAbsPath: string | null = null;
        let didPathSwap = false;

        if (!useInPlace) {
          const allocated = await allocateNewAppPath({
            appId,
            newName: appRecord.name,
          });
          if (!pathsEqualCaseInsensitive(allocated.newAbsPath, oldAbsPath)) {
            newSlug = allocated.newSlug;
            newAbsPath = allocated.newAbsPath;
            didPathSwap = true;
          }
        }

        let appWasStopped = false;

        if (didPathSwap && newAbsPath && newSlug) {
          // Path-swap branch: build the template at a new directory, migrate
          // preserved files (.git, .dyad, .env*) from the old directory, update
          // the DB, then best-effort delete the old directory. This avoids
          // Windows file-lock failures on node_modules/build artifacts.
          const tempRoot = await fsPromises.mkdtemp(
            path.join(os.tmpdir(), "dyad-template-"),
          );
          const stagedTemplatePath = path.join(tempRoot, "app");

          let newDirCreated = false;
          let dbUpdated = false;
          let noOpAbort = false;

          try {
            await createFromTemplate({
              fullAppPath: stagedTemplatePath,
              templateId,
            });

            const appInfo = runningApps.get(appId);
            if (appInfo) {
              await stopAppByInfo(appId, appInfo);
              appWasStopped = true;
            }

            await fsPromises.mkdir(path.dirname(newAbsPath), {
              recursive: true,
            });
            await fsPromises.cp(stagedTemplatePath, newAbsPath, {
              recursive: true,
            });
            newDirCreated = true;

            // Before `.git` moves: see `settleE2eTestCleanupsForApp`.
            await settleE2eTestCleanupsForApp(appId);
            await copyPreservedEntries({
              fromPath: oldAbsPath,
              toPath: newAbsPath,
            });

            // The new template's `.gitignore` likely doesn't contain `.dyad/`,
            // so re-apply it before staging to keep internal metadata out of
            // git.
            await ensureDyadGitignored(newAbsPath);

            const commitHash = await gitService.stageAllAndCommitIfChanged({
              path: newAbsPath,
              message: `Apply ${templateId} template`,
            });

            if (commitHash === null) {
              // No-op: template produced the same content. Discard the new
              // dir, leave the DB pointing at the old path, and report no
              // apply. The dev server still needs restart if we stopped it.
              logger.info(
                `Template ${templateId} already applied to app ${appId}, skipping commit (path-swap branch)`,
              );
              noOpAbort = true;
              await fsPromises.rm(newAbsPath, { recursive: true, force: true });
              return { applied: false, needsRestart: appWasStopped };
            }

            await db
              .update(apps)
              .set({ path: newSlug })
              .where(eq(apps.id, appId));
            dbUpdated = true;
            // The repository moved with `.git`; point the app's isolated
            // chat workspaces at its new location.
            await chatWorkspaceService.reconnectAfterAppMove(appId);

            if (chatId) {
              const chatRecord = await db.query.chats.findFirst({
                where: eq(chats.id, chatId),
                columns: { initialCommitHash: true },
              });
              if (!chatRecord?.initialCommitHash) {
                await db
                  .update(chats)
                  .set({ initialCommitHash: commitHash })
                  .where(eq(chats.id, chatId));
              }
            }
          } catch (error) {
            logger.error(
              `Failed to swap-apply template ${templateId} for app ${appId} (old=${oldAbsPath}, new=${newAbsPath}):`,
              error,
            );
            if (newDirCreated && !dbUpdated && !noOpAbort) {
              try {
                await fsPromises.rm(newAbsPath, {
                  recursive: true,
                  force: true,
                });
              } catch (cleanupError) {
                logger.warn(
                  `Failed to clean up partial new app directory ${newAbsPath}:`,
                  cleanupError,
                );
              }
            }
            if (appWasStopped) {
              throw new DyadError(
                `Failed to apply template "${templateId}". The dev server was stopped before the failure and will need to be started manually. (${
                  error instanceof Error ? error.message : String(error)
                })`,
                DyadErrorKind.Unknown,
              );
            }
            throw error;
          } finally {
            await fsPromises.rm(tempRoot, {
              recursive: true,
              force: true,
            });
          }

          // Best-effort old-dir cleanup. Why is this just a warning? Windows
          // can hold aggressive file locks on build artifacts that survive a
          // dev-server stop. The user's app already lives at newAbsPath; a
          // leftover old directory is annoying but not fatal.
          try {
            await fsPromises.rm(oldAbsPath, { recursive: true, force: true });
          } catch (error) {
            logger.warn(
              `Error deleting old app directory ${oldAbsPath}:`,
              error,
            );
          }

          return templateApplied(newAbsPath);
        }

        // In-place branch (imported apps OR slug already matches existing path).
        ({ appWasStopped } = await applyTemplateInPlace({
          appId,
          appPath: workingPath,
          templateId,
        }));

        // The new template's `.gitignore` likely doesn't contain `.dyad/`, so
        // re-apply it before staging to keep internal metadata out of git.
        await ensureDyadGitignored(workingPath);

        // If the clear-and-recopy produced no effective diff (e.g. the template
        // is already applied), skip the commit — git would fail with "nothing to
        // commit" — and report that no change was applied. The dev server still
        // needs to be restarted if we stopped it above, otherwise the preview
        // would remain offline after a no-op apply.
        const commitHash = await gitService.stageAllAndCommitIfChanged({
          path: workingPath,
          message: `Apply ${templateId} template`,
        });
        if (commitHash === null) {
          logger.info(
            `Template ${templateId} already applied to app ${appId}, skipping commit`,
          );
          return { applied: false, needsRestart: appWasStopped };
        }

        if (chatId) {
          const chatRecord = await db.query.chats.findFirst({
            where: eq(chats.id, chatId),
            columns: { initialCommitHash: true },
          });
          if (!chatRecord?.initialCommitHash) {
            await db
              .update(chats)
              .set({ initialCommitHash: commitHash })
              .where(eq(chats.id, chatId));
          }
        }

        return templateApplied(workingPath);
      },
    );

    // A chat in an isolated workspace previews its worktree, not the app's
    // folder, so bring its (idle, fully merged) workspace onto the new
    // template too. This runs after the app's claims are released (one app's
    // claims are never nested); the sync takes the workspace's claims and is
    // admitted on the app id itself, so app deletion refuses or drains it.
    //
    // For such a chat the app folder's dev server, if it was stopped above,
    // is deliberately not restarted here: the chat does not preview it, and
    // the template removed its `node_modules` anyway. The preview panel
    // starts it on demand (with a fresh install) the next time anything
    // previews the app's folder.
    const workspace =
      result.applied && chatId ? getWorkspaceForChat(chatId) : undefined;
    if (workspace?.appId !== appId || !chatId)
      return { ...result, runtimeAppId: appId };
    // A dormant checkout syncs when it is restored. Any other state that is
    // not active has no workspace runtime to restart, so keep the app's.
    if (workspace.status === "dormant") {
      return {
        ...result,
        needsRestart: false,
        runtimeAppId: workspaceRuntimeId(workspace.id),
      };
    }
    if (workspace.status !== "active")
      return { ...result, runtimeAppId: appId };
    const syncedRuntimeId =
      await chatWorkspaceService.synchronizeIdleWorkspace(chatId);
    if (syncedRuntimeId !== null) {
      return { ...result, runtimeAppId: syncedRuntimeId };
    }
    // The worktree has its own unmerged work, so it keeps its code until it
    // merges; restarting (and reinstalling) the app's folder, which the chat
    // does not preview, would only cost time.
    return {
      ...result,
      needsRestart: false,
      runtimeAppId: workspaceRuntimeId(workspace.id),
    };
  });
}
