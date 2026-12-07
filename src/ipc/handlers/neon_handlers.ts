import fs from "node:fs/promises";
import type { IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { createTestOnlyLoggedHandler } from "./safe_handle";
import { createTypedHandler } from "./base";
import type { IpcContract } from "../contracts/core";
import { handleNeonOAuthReturn } from "../../neon_admin/neon_return_handler";
import {
  NEON_PROJECT_ACCESS_DENIED_MESSAGE,
  NEON_PROJECT_NOT_FOUND_MESSAGE,
} from "@/shared/neon_auth";
import { runOAuthReturnExchange } from "./connection_flow_handlers";
import {
  getCachedEmailPasswordConfig,
  getNeonClient,
  getNeonErrorMessage,
  getNeonOrganizationId,
  invalidateEmailPasswordConfigCache,
} from "../../neon_admin/neon_management_client";
import { neonContracts, type NeonBranch } from "../types/neon";
import { db } from "../../db";
import { apps } from "../../db/schema";
import { and, eq } from "drizzle-orm";
import { EndpointType } from "@neondatabase/api-client";
import { retryOnLocked } from "../utils/retryOnLocked";
import { reportingNeonBranchCreate } from "../utils/neon_branch_telemetry";
import {
  createRootBranch,
  getDevelopmentBranchStatus,
  LeakedBackupsAtBranchLimitError,
  migrateDevelopmentBranch,
  MigrationRefusedError,
  type MigrationStep,
} from "../utils/neon_dev_branch";
import { sendTelemetryEvent } from "../utils/telemetry";
import { getPreciseNeonTimestamp } from "../utils/neon_timestamp_utils";
import { getConnectionUri } from "../../neon_admin/neon_context";
import {
  CopyVerificationError,
  prepareSchemaOnlyBranchForNeonAuth,
} from "../utils/neon_branch_data";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { isNeonAuthError } from "@/neon_admin/neon_errors";
import { canUseUnsafeNeonBranch } from "@/shared/neon_branch_protection";
import { readSettings } from "@/main/settings";
import {
  getEnvFilePath,
  readEnvFileIfExists,
  removeNeonEnvVars,
} from "../utils/app_env_var_utils";
import {
  logger,
  combineWarnings,
  buildNeonAuthActivationWarning,
  getAppWithNeonBranch,
  getSelectedDeployBranchType,
  ensureNeonAuth,
  autoInjectNeonEnvVars,
  assertNoSupabaseProject,
  assertNoNeonProject,
  getOrCreateNeonAuthCookieSecret,
  syncActiveNeonAuthCookieSecretFromEnv,
  resolveNeonBranchEnvVars,
  type NeonBranchType,
} from "../utils/neon_utils";
import {
  ensureNitroIfVite,
  NITRO_SETUP_FILES,
  type EnsureNitroResult,
} from "../utils/nitro_setup";
import {
  commitDyadSetupWhenFree,
  readDyadSetupBaseline,
  type DyadSetupBaseline,
} from "../services/app_folder_setup_commit";
import { getDyadAppPath, getUserDataPath } from "@/paths/paths";
import path from "node:path";
import { gitCurrentBranch } from "../utils/git_utils";
import { createAppOperationHandler } from "@/ipc/utils/app_mutation_lock";
import {
  appOperationCoordinator,
  readAppResource,
} from "@/ipc/services/app_operation_coordinator";
import type { AppOperationRequest } from "@/ipc/services/app_operation_coordinator";

const testOnlyHandle = createTestOnlyLoggedHandler(logger);
const NEON_APP_MUTATION_RESOURCES = [
  readAppResource("app-path"),
  "provider",
  "repository",
  "runtime-config",
] as const;

function createLockedHandler<
  TChannel extends string,
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
>(
  contract: IpcContract<TChannel, TInput, TOutput>,
  handler: (
    event: IpcMainInvokeEvent,
    input: z.infer<TInput>,
  ) => Promise<z.infer<TOutput>>,
  resources: AppOperationRequest["resources"] = NEON_APP_MUTATION_RESOURCES,
  refuseWhenRecording = "change this app's database",
): void {
  createTypedHandler(
    contract,
    createAppOperationHandler(
      `neon:${contract.channel}`,
      resources,
      handler,
      // A recording holds provider, repository and runtime-config for its whole
      // session, and this queue has no timeout — so without the refusal a Neon
      // mutation sits on a spinner for up to the 30-minute cap with nothing on
      // screen saying why. It also rewrites the `.env.local` the session has
      // swapped for its isolated branch.
      refuseWhenRecording,
    ),
  );
}

/**
 * Telemetry for a migration that did not succeed: "refused" when it stopped
 * before changing anything because of the user's project or apps, "failed"
 * when it went wrong partway (and rolled back). Fixed categories only: error
 * text can carry user data.
 */
function classifyMigrationError(
  error: unknown,
  step: MigrationStep | undefined,
): Record<string, string | number | boolean> {
  if (error instanceof LeakedBackupsAtBranchLimitError) {
    return { outcome: "refused", reason: "branch-limit" };
  }
  if (error instanceof MigrationRefusedError) {
    return { outcome: "refused", reason: error.reason };
  }
  // Before the first step nothing has changed; a refusal there is e.g. an
  // active recording session.
  if (
    step === undefined &&
    isDyadError(error) &&
    (error.kind === DyadErrorKind.Precondition ||
      error.kind === DyadErrorKind.Conflict)
  ) {
    return { outcome: "refused", reason: "other" };
  }
  const neonStatus = (error as { response?: { status?: unknown } })?.response
    ?.status;
  return {
    outcome: "failed",
    step: step ?? "prepare",
    rowCountMismatch: error instanceof CopyVerificationError,
    ...(typeof neonStatus === "number" ? { neonStatus } : {}),
  };
}

/** Apps (this one included) linked to the same Neon development branch. */
async function appsOnDevelopmentBranch(app: {
  neonProjectId: string | null;
  neonDevelopmentBranchId: string | null;
}) {
  if (!app.neonProjectId || !app.neonDevelopmentBranchId) return [];
  return db
    .select()
    .from(apps)
    .where(
      and(
        eq(apps.neonProjectId, app.neonProjectId),
        eq(apps.neonDevelopmentBranchId, app.neonDevelopmentBranchId),
      ),
    );
}

/**
 * Runs `fn` holding the Neon mutation claims on every app in `appIds`,
 * acquired in ascending app-ID order as cross-app operations must.
 */
function withAppsLocked<T>(appIds: number[], fn: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...new Set(appIds)].sort((a, b) => a - b);
  if (first === undefined) return fn();
  return appOperationCoordinator.run(
    {
      appId: first,
      operation: "neon:migrate-development-branch",
      resources: NEON_APP_MUTATION_RESOURCES,
      refuseWhenRecording: "change this app's database",
    },
    () => withAppsLocked(rest, fn),
  );
}

/**
 * The Nitro server layer is written into the app's folder. When chats work in
 * worktrees nothing commits it there, so they would never get it (their
 * agent is still told the app has one) and every merge touching
 * package.json or the Vite config would wait on it: commit it once this
 * handler's claims are released. Not on failure: the setup was rolled back.
 */
function commitNitroSetupForChats(
  appId: number,
  nitroSetup: EnsureNitroResult | null,
  baseline: DyadSetupBaseline | null,
): void {
  if (!nitroSetup?.files.length) return;
  void commitDyadSetupWhenFree({
    appId,
    paths: nitroSetup.files,
    message: "Set up the Nitro server layer for Neon",
    baseline,
  });
}

/**
 * Read before the Nitro setup writes, so its commit leaves out files that
 * already held the user's own edits.
 */
function readNitroSetupBaseline(
  appId: number,
  appPath: string,
): Promise<DyadSetupBaseline | null> {
  return readDyadSetupBaseline({ appId, appPath, paths: NITRO_SETUP_FILES });
}

async function restoreEnvFileSnapshot({
  appPath,
  snapshot,
}: {
  appPath: string;
  snapshot: string | null | undefined;
}): Promise<void> {
  if (snapshot === undefined) {
    // Snapshot was never taken — don't touch the file.
    return;
  }
  const envFilePath = getEnvFilePath({ appPath });
  if (snapshot === null) {
    await fs.rm(envFilePath, { force: true });
    return;
  }

  await fs.writeFile(envFilePath, snapshot);
}

export function registerNeonHandlers() {
  // Do not use log handler because there's sensitive data in the response
  createLockedHandler(neonContracts.createProject, async (_, params) => {
    const { name, appId } = params;
    const neonClient = await getNeonClient();

    logger.info(`Creating Neon project: ${name} for app ${appId}`);

    await assertNoSupabaseProject(appId);
    await assertNoNeonProject(appId);

    // Fetch app path upfront for env-var injection later
    const appRecord = await db
      .select({ path: apps.path })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1);
    if (appRecord.length === 0) {
      throw new DyadError(
        `App with ID ${appId} not found`,
        DyadErrorKind.NotFound,
      );
    }
    const appPath = appRecord[0].path;
    const resolvedAppPath = getDyadAppPath(appPath);

    // Vite apps need a Nitro server layer to safely host server-only Neon code
    // (DATABASE_URL, neon client, auth secrets). Add it before any Neon API
    // calls so a Nitro failure won't orphan a Neon project.
    const nitroBaseline = await readNitroSetupBaseline(appId, resolvedAppPath);
    const nitroSetup = await ensureNitroIfVite(resolvedAppPath);
    const nitroWarnings = nitroSetup.warningMessages;
    let nitroRolledBack = false;
    const rollbackNitroOnce = async () => {
      if (nitroRolledBack) return;
      nitroRolledBack = true;
      try {
        await nitroSetup.rollback();
      } catch (rollbackError) {
        logger.error(
          `Failed to roll back Nitro setup for app ${appId}: ${rollbackError}`,
        );
      }
    };

    try {
      // Get the organization ID
      const orgId = await getNeonOrganizationId();

      // Create project with retry on locked errors
      const response = await retryOnLocked(
        () =>
          neonClient.createProject({
            project: {
              name: name,
              org_id: orgId,
            },
          }),
        `Create project ${name} for app ${appId}`,
      );

      if (!response.data.project) {
        throw new DyadError(
          "Failed to create project: No project data returned.",
          DyadErrorKind.External,
        );
      }

      if (!response.data.branch) {
        throw new DyadError(
          "Failed to create project: No branch data returned.",
          DyadErrorKind.External,
        );
      }

      const project = response.data.project;
      const mainBranch = response.data.branch;
      const authWarnings: string[] = [];
      // For telemetry on the root development branch setup, which depends on
      // preparing a schema-only branch for Neon Auth.
      let developmentPrepared = true;
      const authOn = { main: true, development: true, preview: true };

      // Snapshot env file before modification so we can restore on failure
      let envFileSnapshot: string | null | undefined = undefined;

      // Post-creation steps: if any fail, best-effort delete the orphan project
      try {
        envFileSnapshot = await readEnvFileIfExists({ appPath });

        // The development branch must be a root branch so database reverts
        // can delete their backups (see neon_dev_branch.ts). Create it before
        // enabling Neon Auth on main: a schema-only branch copies main's
        // neon_auth schema, which would block provisioning auth on it.
        const {
          branch: developmentBranch,
          connectionUri: developmentConnectionUri,
        } = await createRootBranch({
          projectId: project.id,
          sourceBranchId: mainBranch.id,
          name: "development",
        });
        // If this fails, enabling Neon Auth on development below fails too,
        // which is reported as a warning rather than failing the project.
        await prepareSchemaOnlyBranchForNeonAuth(
          developmentConnectionUri,
        ).catch((error) => {
          developmentPrepared = false;
          logger.warn(
            `Failed to prepare development branch ${developmentBranch.id} for Neon Auth: ${error}`,
          );
        });

        // Enable Neon Auth on the main branch
        if (
          !(await ensureNeonAuth({
            projectId: project.id,
            branchId: mainBranch.id,
          }))
        ) {
          authOn.main = false;
          authWarnings.push(buildNeonAuthActivationWarning("production"));
        }

        // Enable Neon Auth on the development branch
        if (
          !(await ensureNeonAuth({
            projectId: project.id,
            branchId: developmentBranch.id,
          }))
        ) {
          authOn.development = false;
          authWarnings.push(buildNeonAuthActivationWarning("development"));
        }

        // Create preview branch as a child of development
        const previewBranchResponse = await reportingNeonBranchCreate(
          "preview",
          () =>
            retryOnLocked(
              () =>
                neonClient.createProjectBranch(project.id, {
                  endpoints: [{ type: EndpointType.ReadWrite }],
                  branch: {
                    name: "preview",
                    parent_id: developmentBranch.id,
                  },
                }),
              `Create preview branch for project ${project.id}`,
            ),
        );

        if (
          !previewBranchResponse.data.branch ||
          !previewBranchResponse.data.connection_uris ||
          previewBranchResponse.data.connection_uris.length === 0
        ) {
          throw new DyadError(
            "Failed to create preview branch: No branch data returned.",
            DyadErrorKind.External,
          );
        }

        const previewBranch = previewBranchResponse.data.branch;

        // Enable Neon Auth on the preview branch
        if (
          !(await ensureNeonAuth({
            projectId: project.id,
            branchId: previewBranch.id,
          }))
        ) {
          authOn.preview = false;
          authWarnings.push(buildNeonAuthActivationWarning("preview"));
        }

        // Store project and branch info in the app's DB row
        await db
          .update(apps)
          .set({
            neonProjectId: project.id,
            neonDevelopmentBranchId: developmentBranch.id,
            neonPreviewBranchId: previewBranch.id,
            neonActiveBranchId: developmentBranch.id,
          })
          .where(eq(apps.id, appId));

        const connectionUri = developmentConnectionUri;

        // Auto-inject env vars into the app's .env.local
        const warning = combineWarnings(
          ...nitroWarnings,
          ...authWarnings,
          await autoInjectNeonEnvVars({
            appId,
            appPath,
            projectId: project.id,
            branchId: developmentBranch.id,
            branchType: "development",
          }),
        );

        sendTelemetryEvent("neon:project-created", {
          outcome: "succeeded",
          developmentPrepared,
          authOnMain: authOn.main,
          authOnDevelopment: authOn.development,
          authOnPreview: authOn.preview,
        });
        logger.info(
          `Successfully created Neon project: ${project.id} with main branch: ${mainBranch.id} and development branch: ${developmentBranch.id} for app ${appId}`,
        );
        commitNitroSetupForChats(appId, nitroSetup, nitroBaseline);
        return {
          id: project.id,
          name: project.name,
          connectionString: connectionUri,
          branchId: developmentBranch.id,
          warning,
        };
      } catch (postCreateError) {
        const neonStatus = (
          postCreateError as { response?: { status?: unknown } }
        )?.response?.status;
        sendTelemetryEvent("neon:project-created", {
          outcome: "failed",
          developmentPrepared,
          ...(typeof neonStatus === "number" ? { neonStatus } : {}),
        });
        // Best-effort cleanup: delete the orphan Neon project
        logger.warn(
          `Post-creation step failed for project ${project.id}, attempting cleanup: ${postCreateError}`,
        );
        try {
          await neonClient.deleteProject(project.id);
          logger.info(
            `Successfully cleaned up orphan Neon project ${project.id}`,
          );
        } catch (deleteError) {
          logger.error(
            `Failed to clean up orphan Neon project ${project.id}: ${deleteError}`,
          );
        }
        // Clear stale Neon references from the app row so it doesn't
        // point at the now-deleted project.
        try {
          await db
            .update(apps)
            .set({
              neonProjectId: null,
              neonDevelopmentBranchId: null,
              neonPreviewBranchId: null,
              neonActiveBranchId: null,
              neonProductionAuthCookieSecret: null,
              neonDevelopmentAuthCookieSecret: null,
              selectedDatabaseBranchType: null,
            })
            .where(eq(apps.id, appId));
        } catch (dbCleanupError) {
          logger.error(
            `Failed to clear Neon fields from app ${appId} after project cleanup: ${dbCleanupError}`,
          );
        }
        // Restore env file to pre-modification state
        try {
          await restoreEnvFileSnapshot({
            appPath,
            snapshot: envFileSnapshot,
          });
        } catch (envCleanupError) {
          logger.error(
            `Failed to restore .env.local for app ${appId} after project cleanup: ${envCleanupError}`,
          );
        }
        // Roll back the Nitro server layer we added at the top of this
        // handler so a failed connect doesn't leave the app with
        // nitro.config.ts, server/, vite.config.ts edits, and AI_RULES
        // changes for a project that was never linked.
        await rollbackNitroOnce();
        throw postCreateError;
      }
    } catch (error: any) {
      // Catches errors from pre-postCreate steps (e.g. getNeonOrganizationId,
      // createProject). The postCreate inner catch already rolled back Nitro
      // for its failures; this handles everything else.
      await rollbackNitroOnce();
      if (error instanceof DyadError) throw error;
      const errorMessage = getNeonErrorMessage(error);
      const message = `Failed to create Neon project for app ${appId}: ${errorMessage}`;
      logger.error(message);
      throw new DyadError(message, DyadErrorKind.External);
    }
  });

  createTypedHandler(neonContracts.getProject, async (_, params) => {
    const { appId } = params;
    logger.info(`Getting Neon project info for app ${appId}`);

    try {
      // Get the app from the database to find the neonProjectId and neonBranchId
      const app = await db
        .select()
        .from(apps)
        .where(eq(apps.id, appId))
        .limit(1);

      if (app.length === 0) {
        throw new DyadError(
          `App with ID ${appId} not found`,
          DyadErrorKind.NotFound,
        );
      }

      const appData = app[0];
      if (!appData.neonProjectId) {
        throw new DyadError(
          `No Neon project found for app ${appId}`,
          DyadErrorKind.External,
        );
      }

      const neonClient = await getNeonClient();

      // Get project info
      const projectResponse = await neonClient.getProject(
        appData.neonProjectId,
      );

      if (!projectResponse.data.project) {
        throw new DyadError(
          "Failed to get project: No project data returned.",
          DyadErrorKind.External,
        );
      }

      const project = projectResponse.data.project;

      // Get list of branches
      const branchesResponse = await neonClient.listProjectBranches({
        projectId: appData.neonProjectId,
      });

      if (!branchesResponse.data.branches) {
        throw new DyadError(
          "Failed to get branches: No branch data returned.",
          DyadErrorKind.External,
        );
      }

      // Map branches to our format
      const branches: NeonBranch[] = branchesResponse.data.branches.map(
        (branch) => {
          let type: "production" | "development" | "snapshot" | "preview";

          if (branch.id === appData.neonDevelopmentBranchId) {
            type = "development";
          } else if (branch.id === appData.neonPreviewBranchId) {
            type = "preview";
          } else if (branch.default) {
            type = "production";
          } else {
            type = "snapshot";
          }

          // Find parent branch name if parent_id exists
          let parentBranchName: string | undefined;
          if (branch.parent_id) {
            const parentBranch = branchesResponse.data.branches?.find(
              (b) => b.id === branch.parent_id,
            );
            parentBranchName = parentBranch?.name;
          }

          return {
            type,
            branchId: branch.id,
            branchName: branch.name,
            lastUpdated: branch.updated_at,
            parentBranchId: branch.parent_id,
            parentBranchName,
          };
        },
      );

      logger.info(`Successfully retrieved Neon project info for app ${appId}`);

      return {
        projectId: project.id,
        projectName: project.name,
        orgId: project.org_id ?? "<unknown_org_id>",
        branches,
      };
    } catch (error) {
      // Log only the message: the raw SDK error carries the request config,
      // including the Authorization header with the user's access token.
      const errorMessage = getNeonErrorMessage(error);
      logger.error(
        `Failed to get Neon project info for app ${appId}: ${errorMessage}`,
      );
      // Includes the reconnect error the Neon client raises for a 401.
      if (isDyadError(error)) throw error;
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (status === 403) {
        throw new DyadError(
          NEON_PROJECT_ACCESS_DENIED_MESSAGE,
          DyadErrorKind.Auth,
        );
      }
      if (status === 404) {
        // Deleted projects and projects hidden from this account look alike.
        throw new DyadError(
          NEON_PROJECT_NOT_FOUND_MESSAGE,
          DyadErrorKind.NotFound,
        );
      }
      throw new DyadError(
        `Failed to get Neon project info: ${errorMessage}`,
        isNeonAuthError(error) ? DyadErrorKind.Auth : DyadErrorKind.External,
      );
    }
  });

  // List all Neon projects for the authenticated user
  createTypedHandler(neonContracts.listProjects, async () => {
    logger.info("Listing Neon projects");

    try {
      const neonClient = await getNeonClient();
      const orgId = await getNeonOrganizationId();

      const response = await neonClient.listProjects({
        org_id: orgId,
        limit: 100,
      });

      if (!response.data.projects) {
        return { projects: [] };
      }

      if (response.data.projects.length >= 100) {
        logger.warn(
          "Neon project list may be truncated — returned 100 projects (the maximum). Some projects may not be shown.",
        );
      }

      return {
        projects: response.data.projects.map((p) => ({
          id: p.id,
          name: p.name,
          regionId: p.region_id,
          createdAt: p.created_at,
        })),
      };
    } catch (error: any) {
      if (error instanceof DyadError) throw error;
      const errorMessage = getNeonErrorMessage(error);
      logger.error(`Failed to list Neon projects: ${errorMessage}`);
      throw new DyadError(
        `Failed to list Neon projects: ${errorMessage}`,
        DyadErrorKind.External,
      );
    }
  });

  // Link an existing Neon project to a Dyad app
  createLockedHandler(neonContracts.setAppProject, async (_, params) => {
    const { appId, projectId } = params;
    logger.info(`Setting Neon project ${projectId} for app ${appId}`);

    await assertNoSupabaseProject(appId);
    await assertNoNeonProject(appId);

    // Fetch app path upfront for env-var injection later
    const appRecord = await db
      .select({ path: apps.path })
      .from(apps)
      .where(eq(apps.id, appId))
      .limit(1);
    if (appRecord.length === 0) {
      throw new DyadError(
        `App with ID ${appId} not found`,
        DyadErrorKind.NotFound,
      );
    }
    const appPath = appRecord[0].path;
    const resolvedAppPath = getDyadAppPath(appPath);

    const envFileSnapshot = await readEnvFileIfExists({ appPath });
    let nitroSetup: EnsureNitroResult | null = null;
    let nitroBaseline: DyadSetupBaseline | null = null;

    try {
      // Validate the Neon project exists and is accessible BEFORE installing
      // Nitro, so an auth/project-id failure doesn't leave the app with a
      // half-installed Nitro server layer.
      const neonClient = await getNeonClient();
      const branchesResponse = await neonClient.listProjectBranches({
        projectId,
      });

      if (!branchesResponse.data.branches) {
        throw new DyadError(
          "Failed to get branches for project",
          DyadErrorKind.External,
        );
      }

      const branches = branchesResponse.data.branches;

      // Find development branch by name first, then fall back to non-default/non-preview
      const defaultBranch = branches.find((b) => b.default);
      const dedicatedDevBranch = branches.find((b) => b.name === "development");

      if (
        !dedicatedDevBranch &&
        !canUseUnsafeNeonBranch(readSettings(), false)
      ) {
        throw new DyadError(
          "Create a development branch named development in Neon before connecting this project. To use production while building, disable Protect Neon database branches in Settings > Experiments.",
          DyadErrorKind.Precondition,
        );
      }

      const previewBranch = branches.find((b) => b.name === "preview");

      // Use the dedicated development branch if found, otherwise fall back to default
      // for the active branch only. neonDevelopmentBranchId should be null when
      // no dedicated development branch exists to prevent destructive operations
      // against the production/default branch.
      const activeBranchId =
        dedicatedDevBranch?.id ?? defaultBranch?.id ?? null;

      if (!activeBranchId) {
        throw new DyadError(
          "Linked Neon project has no writable branch. Create a development branch in Neon before connecting this app.",
          DyadErrorKind.Precondition,
        );
      }

      // Validate the branch choice before changing the app's files.
      nitroBaseline = await readNitroSetupBaseline(appId, resolvedAppPath);
      nitroSetup = await ensureNitroIfVite(resolvedAppPath);

      await db
        .update(apps)
        .set({
          neonProjectId: projectId,
          neonDevelopmentBranchId: dedicatedDevBranch?.id ?? null,
          neonPreviewBranchId: previewBranch?.id ?? null,
          neonActiveBranchId: activeBranchId,
        })
        .where(eq(apps.id, appId));

      // Auto-inject env vars into the app's .env.local
      const branchType: NeonBranchType =
        activeBranchId === dedicatedDevBranch?.id
          ? "development"
          : "production";
      let warning: string | undefined;
      try {
        warning = await autoInjectNeonEnvVars({
          appId,
          appPath,
          projectId,
          branchId: activeBranchId,
          branchType,
        });
      } catch (envError) {
        // Revert the DB update so the app doesn't end up half-linked
        logger.warn(
          `autoInjectNeonEnvVars failed for app ${appId}, reverting DB update: ${envError}`,
        );
        try {
          await db
            .update(apps)
            .set({
              neonProjectId: null,
              neonDevelopmentBranchId: null,
              neonPreviewBranchId: null,
              neonActiveBranchId: null,
              neonProductionAuthCookieSecret: null,
              neonDevelopmentAuthCookieSecret: null,
              selectedDatabaseBranchType: null,
            })
            .where(eq(apps.id, appId));
        } catch (revertError) {
          logger.error(
            `Failed to revert Neon fields from app ${appId}: ${revertError}`,
          );
        }
        try {
          await restoreEnvFileSnapshot({
            appPath,
            snapshot: envFileSnapshot,
          });
        } catch (restoreError) {
          logger.error(
            `Failed to restore .env.local for app ${appId}: ${restoreError}`,
          );
        }
        throw envError;
      }

      logger.info(
        `Successfully linked Neon project ${projectId} to app ${appId}`,
      );
      commitNitroSetupForChats(appId, nitroSetup, nitroBaseline);
      return {
        success: true,
        warning: combineWarnings(...nitroSetup.warningMessages, warning),
      };
    } catch (error: any) {
      // Roll back the Nitro server layer we added so a failed link doesn't
      // leave the app with nitro.config.ts, server/, vite.config.ts edits,
      // and AI_RULES changes for a project that was never linked.
      if (nitroSetup) {
        try {
          await nitroSetup.rollback();
        } catch (rollbackError) {
          logger.error(
            `Failed to roll back Nitro setup for app ${appId}: ${rollbackError}`,
          );
        }
      }
      if (error instanceof DyadError) throw error;
      const errorMessage = getNeonErrorMessage(error);
      logger.error(
        `Failed to set Neon project for app ${appId}: ${errorMessage}`,
      );
      throw new DyadError(
        `Failed to set Neon project for app ${appId}: ${errorMessage}`,
        DyadErrorKind.External,
      );
    }
  });

  // Unlink a Neon project from a Dyad app
  createLockedHandler(neonContracts.unsetAppProject, async (_, params) => {
    const { appId } = params;
    logger.info(`Unsetting Neon project for app ${appId}`);

    try {
      // Fetch the app record to get its path before clearing Neon fields
      const appRecord = await db
        .select()
        .from(apps)
        .where(eq(apps.id, appId))
        .limit(1);

      // Update DB first (easy to verify), then remove env vars.
      // If env removal fails, DB is correct and stale env vars are harmless.
      await db
        .update(apps)
        .set({
          neonProjectId: null,
          neonDevelopmentBranchId: null,
          neonPreviewBranchId: null,
          neonActiveBranchId: null,
          neonProductionAuthCookieSecret: null,
          neonDevelopmentAuthCookieSecret: null,
          selectedDatabaseBranchType: null,
        })
        .where(eq(apps.id, appId));

      const { reconcileRunningNeonPreview } =
        await import("../services/app_runtime_service");
      await reconcileRunningNeonPreview(appId, null);
      if (appRecord.length > 0) {
        await removeNeonEnvVars({ appPath: appRecord[0].path });
      }
      logger.info(`Successfully unlinked Neon project from app ${appId}`);
      return { success: true };
    } catch (error: any) {
      const errorMessage = getNeonErrorMessage(error);
      logger.error(
        `Failed to unset Neon project for app ${appId}: ${errorMessage}`,
      );
      throw new DyadError(
        `Failed to unset Neon project for app ${appId}: ${errorMessage}`,
        DyadErrorKind.External,
      );
    }
  });

  // Set the active branch for SQL execution
  createLockedHandler(neonContracts.setActiveBranch, async (_, params) => {
    const { appId, branchId } = params;
    logger.info(`Setting active Neon branch ${branchId} for app ${appId}`);

    try {
      const appRecord = await db
        .select()
        .from(apps)
        .where(eq(apps.id, appId))
        .limit(1);

      if (appRecord.length === 0) {
        throw new DyadError(
          `App with ID ${appId} not found`,
          DyadErrorKind.NotFound,
        );
      }

      const appData = appRecord[0];
      const envFileSnapshot = await readEnvFileIfExists({
        appPath: appData.path,
      });

      if (!appData.neonProjectId) {
        throw new DyadError(
          `No Neon project found for app ${appId}`,
          DyadErrorKind.Precondition,
        );
      }

      // Validate that the branch belongs to this project
      const neonClient = await getNeonClient();
      const branchResponse = await neonClient.getProjectBranch(
        appData.neonProjectId,
        branchId,
      );
      if (branchResponse.data.branch?.project_id !== appData.neonProjectId) {
        throw new DyadError(
          `Branch ${branchId} does not belong to Neon project ${appData.neonProjectId}`,
          DyadErrorKind.Precondition,
        );
      }

      if (branchId === appData.neonPreviewBranchId) {
        throw new DyadError(
          "Preview branches are used for historical rollback and cannot be selected as the active Neon branch.",
          DyadErrorKind.Precondition,
        );
      }

      if (
        branchResponse.data.branch.default &&
        branchId !== appData.neonDevelopmentBranchId &&
        !canUseUnsafeNeonBranch(
          readSettings(),
          branchId ===
            (appData.neonActiveBranchId ?? appData.neonDevelopmentBranchId),
        )
      ) {
        throw new DyadError(
          "Using production while building can damage live data. Use the development branch, or disable Protect Neon database branches in Settings > Experiments.",
          DyadErrorKind.Precondition,
        );
      }

      const branchType: NeonBranchType =
        branchId === appData.neonDevelopmentBranchId
          ? "development"
          : "production";

      // Back-compat for existing apps: the OUTGOING branch's actual cookie
      // secret may only exist in .env.local, or a prior build may have put a
      // generated value in DB. Capture the runtime env value before
      // autoInjectNeonEnvVars overwrites .env.local with the incoming branch.
      // Preview branches do not have a persisted cookie-secret column, so skip
      // that outgoing shape.
      const outgoingBranchId =
        appData.neonActiveBranchId ?? appData.neonDevelopmentBranchId;
      if (
        outgoingBranchId &&
        outgoingBranchId !== appData.neonPreviewBranchId
      ) {
        const outgoingBranchType: NeonBranchType =
          outgoingBranchId === appData.neonDevelopmentBranchId
            ? "development"
            : "production";
        await syncActiveNeonAuthCookieSecretFromEnv({
          appData,
          branchType: outgoingBranchType,
        });
      }

      // Lock in the per-branch cookie secret using PRE-update appData (old
      // active branch). After the DB flip below, autoInjectNeonEnvVars hits
      // the DB-hit path and returns this same value — no risk of falsely
      // adopting the previous branch's .env.local secret as the new branch's.
      await getOrCreateNeonAuthCookieSecret({ appData, branchType });

      // Update DB first, then inject env vars.
      // If env injection fails, revert the DB update so the app and env stay in sync.
      const previousActiveBranchId = appData.neonActiveBranchId;
      const previousSelectedDatabaseBranchType =
        appData.selectedDatabaseBranchType;
      // When production becomes active, the DatabaseSection renders the
      // production-only state and ignores any prior deploy-branch pick. Clear
      // the stored selection so backend consumers (Vercel sync, sync preview)
      // that fall back to `getSelectedDeployBranchType` don't push a stale
      // "development" choice on the first deploy. Null is treated as production
      // by those consumers.
      await db
        .update(apps)
        .set({
          neonActiveBranchId: branchId,
          ...(branchType === "production"
            ? { selectedDatabaseBranchType: null }
            : {}),
        })
        .where(eq(apps.id, appId));

      let warning: string | undefined;
      try {
        warning = await autoInjectNeonEnvVars({
          appId,
          appPath: appData.path,
          projectId: appData.neonProjectId!,
          branchId,
          branchType,
        });
      } catch (envError) {
        logger.warn(
          `autoInjectNeonEnvVars failed for app ${appId}, reverting active branch: ${envError}`,
        );
        try {
          await db
            .update(apps)
            .set({
              neonActiveBranchId: previousActiveBranchId,
              selectedDatabaseBranchType: previousSelectedDatabaseBranchType,
            })
            .where(eq(apps.id, appId));
        } catch (revertError) {
          logger.error(
            `Failed to revert active branch for app ${appId}: ${revertError}`,
          );
        }
        try {
          await restoreEnvFileSnapshot({
            appPath: appData.path,
            snapshot: envFileSnapshot,
          });
        } catch (restoreError) {
          logger.error(
            `Failed to restore .env.local for app ${appId}: ${restoreError}`,
          );
        }
        throw envError;
      }

      logger.info(
        `Successfully set active branch ${branchId} for app ${appId}`,
      );
      return { success: true, warning };
    } catch (error: any) {
      if (error instanceof DyadError) throw error;
      const errorMessage = getNeonErrorMessage(error);
      logger.error(
        `Failed to set active branch for app ${appId}: ${errorMessage}`,
      );
      throw new DyadError(
        `Failed to set active branch for app ${appId}: ${errorMessage}`,
        DyadErrorKind.External,
      );
    }
  });

  // Get email and password config for the active branch
  createTypedHandler(
    neonContracts.getEmailPasswordConfig,
    async (_, params) => {
      const { appData, branchId } = await getAppWithNeonBranch(params.appId);
      return getCachedEmailPasswordConfig(appData.neonProjectId!, branchId);
    },
  );

  // Update email verification setting for the active branch
  createTypedHandler(
    neonContracts.updateEmailVerification,
    async (_, params) => {
      const { appData, branchId } = await getAppWithNeonBranch(params.appId);
      const neonClient = await getNeonClient();

      const response = await neonClient.updateNeonAuthEmailAndPasswordConfig(
        appData.neonProjectId!,
        branchId,
        {
          require_email_verification: params.requireEmailVerification,
          send_verification_email_on_sign_up: params.requireEmailVerification,
        },
      );
      invalidateEmailPasswordConfigCache(appData.neonProjectId!, branchId);
      return response.data;
    },
  );

  // Do not use log handler because there's sensitive data in the response
  createLockedHandler(
    neonContracts.getBranchEnvVars,
    async (_, params) => {
      const { appId, branchType } = params;

      const appRows = await db
        .select()
        .from(apps)
        .where(eq(apps.id, appId))
        .limit(1);
      if (appRows.length === 0) {
        throw new DyadError(
          `App with ID ${appId} not found`,
          DyadErrorKind.NotFound,
        );
      }
      // Provision-on-view: resolveNeonBranchEnvVars ensures Neon Auth is active
      // and (for Next.js) a per-branch cookie secret exists, so the previewed
      // values match what gets injected into .env.local / Vercel.
      const { databaseUrl, neonAuthBaseUrl, neonAuthCookieSecret } =
        await resolveNeonBranchEnvVars({ appData: appRows[0], branchType });

      return { databaseUrl, neonAuthBaseUrl, neonAuthCookieSecret };
    },
    [readAppResource("app-path"), "provider", "runtime-config"],
    "load database environment variables",
  );

  // Persist which Neon branch the unified database section deploys/syncs
  // against. This is a lightweight view/deploy preference, intentionally
  // distinct from neonActiveBranchId (the SQL-execution branch). The main
  // process reads it when syncing env vars + trusted domains to Vercel.
  createLockedHandler(
    neonContracts.setSelectedDatabaseBranchType,
    async (_, params) => {
      const { appId, branchType } = params;
      logger.info(
        `Setting selected database branch type for app ${appId}: ${branchType}`,
      );

      // Reject "development" when the app has no development branch — persisting
      // it would later cause env-var/deploy resolution to fail.
      if (branchType === "development") {
        const rows = await db
          .select({
            neonDevelopmentBranchId: apps.neonDevelopmentBranchId,
            selectedDatabaseBranchType: apps.selectedDatabaseBranchType,
          })
          .from(apps)
          .where(eq(apps.id, appId))
          .limit(1);
        if (rows.length === 0) {
          throw new DyadError(
            `App with ID ${appId} not found`,
            DyadErrorKind.NotFound,
          );
        }
        if (!rows[0].neonDevelopmentBranchId) {
          throw new DyadError(
            "This app has no development branch, so it can't be selected for deployment. Create one in Neon first.",
            DyadErrorKind.Precondition,
          );
        }
        if (
          !canUseUnsafeNeonBranch(
            readSettings(),
            rows[0].selectedDatabaseBranchType === "development",
          )
        ) {
          throw new DyadError(
            "Deploy with the production database to protect live data. To select development, disable Protect Neon database branches in Settings > Experiments.",
            DyadErrorKind.Precondition,
          );
        }
      }

      const updated = await db
        .update(apps)
        .set({ selectedDatabaseBranchType: branchType })
        .where(eq(apps.id, appId))
        .returning({ id: apps.id });

      if (updated.length === 0) {
        throw new DyadError(
          `App with ID ${appId} not found`,
          DyadErrorKind.NotFound,
        );
      }

      return { success: true };
    },
    ["provider"],
  );

  createTypedHandler(
    neonContracts.getDevelopmentBranchStatus,
    async (_, { appId }) => {
      const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
      const nothingToMigrate = {
        needsMigration: false,
        otherApps: [],
        appsDeployingWithDevelopment: [],
        leakedBackups: 0,
        branchCount: 0,
      };
      if (!app?.neonProjectId || !app.neonDevelopmentBranchId) {
        return nothingToMigrate;
      }
      const status = await getDevelopmentBranchStatus({
        projectId: app.neonProjectId,
        developmentBranchId: app.neonDevelopmentBranchId,
        previewBranchId: app.neonPreviewBranchId,
      });
      if (status.layout === "root") {
        return nothingToMigrate;
      }
      const sharing = await appsOnDevelopmentBranch(app);
      return {
        // Branches Dyad did not create block the migration, and deleting
        // them is not Dyad's call, so there is nothing to offer.
        needsMigration: status.migratable,
        otherApps: sharing
          .filter((a) => a.id !== appId)
          .map(({ id, name }) => ({ id, name })),
        appsDeployingWithDevelopment: sharing
          .filter((a) => getSelectedDeployBranchType(a) === "development")
          .map(({ id, name }) => ({ id, name })),
        leakedBackups: status.leakedBackups,
        branchCount: status.branchCount,
      };
    },
  );

  // Moves every app on the development branch, since the old branch is
  // deleted. The renderer stops them first, so nothing writes to the
  // database after the timestamp the data is copied at.
  createTypedHandler(
    neonContracts.migrateDevelopmentBranch,
    async (_, { appId }) => {
      const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
      if (!app?.neonProjectId || !app.neonDevelopmentBranchId) {
        throw new DyadError(
          `App ${appId} has no Neon development branch to migrate`,
          DyadErrorKind.Precondition,
        );
      }
      const projectId = app.neonProjectId;
      const developmentBranchId = app.neonDevelopmentBranchId;
      const sharingIds = (await appsOnDevelopmentBranch(app)).map((a) => a.id);
      // In Dyad's own data directory, not the app folder, where agents can
      // read files: it holds the app's data, Neon Auth users included.
      const backupFilePath = path.join(
        getUserDataPath(),
        "neon-backups",
        `${app.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${new Date().toISOString().replace(/[:.]/g, "-")}.sql`,
      );
      const startedAt = Date.now();
      let step: MigrationStep | undefined;
      let result: Awaited<ReturnType<typeof migrateDevelopmentBranch>>;
      try {
        result = await withAppsLocked(sharingIds, async () => {
          // An app linked meanwhile would be moved without being locked or
          // stopped first.
          const sharing = await appsOnDevelopmentBranch(app);
          if (sharing.some((a) => !sharingIds.includes(a.id))) {
            throw new MigrationRefusedError(
              "Another app was connected to this Neon project while preparing the migration. Try again.",
              "apps-changed",
              DyadErrorKind.Conflict,
            );
          }
          // A historical version's preview reads the preview branch, which the
          // migration overwrites and replaces.
          for (const sharingApp of sharing) {
            if (
              (await gitCurrentBranch({
                path: getDyadAppPath(sharingApp.path),
              })) === null
            ) {
              throw new MigrationRefusedError(
                `${sharingApp.name} is showing an earlier version. Return to the latest version before migrating.`,
                "version-preview",
              );
            }
          }
          // The old branch is deleted, which would cut a live app off from its
          // database (and lose its writes) until it is redeployed.
          const deploying = sharing.filter(
            (a) => getSelectedDeployBranchType(a) === "development",
          );
          if (deploying.length > 0) {
            throw new MigrationRefusedError(
              `Can't migrate the development database while ${deploying.map((a) => a.name).join(", ")} deploys with it. Deploy with your production database first.`,
              "deploys-with-development",
            );
          }
          const timestamp = await getPreciseNeonTimestamp({
            neonConnectionUri: await getConnectionUri({
              projectId,
              branchId: developmentBranchId,
            }),
          });
          const migrated = await migrateDevelopmentBranch({
            appIds: sharing.map((a) => a.id),
            projectId,
            developmentBranchId,
            previewBranchId: app.neonPreviewBranchId,
            timestamp,
            backupFilePath,
            onStep: (next) => {
              step = next;
            },
          });
          return migrated;
        });
      } catch (error) {
        sendTelemetryEvent("neon:migration", {
          ...classifyMigrationError(error, step),
          appCount: sharingIds.length,
          durationMs: Date.now() - startedAt,
        });
        throw error;
      }
      sendTelemetryEvent("neon:migration", {
        outcome: "succeeded",
        appCount: sharingIds.length,
        ...result.stats,
        settingsNotCopied: result.notCopied.length,
        durationMs: Date.now() - startedAt,
      });
      logger.info(
        `Migrated the Neon development branch of apps ${sharingIds.join(", ")}`,
      );
      return {
        success: true,
        // An interrupted attempt may be finished without a new backup.
        backupPath: result.backupSaved ? backupFilePath : undefined,
        warning: combineWarnings(
          result.notCopied.length > 0
            ? `Migrated the development database, but these Neon Auth settings could not be copied to the new branch: ${result.notCopied.join(", ")}. Set them up again in the Neon console.`
            : undefined,
          ...result.warnings,
        ),
      };
    },
  );

  testOnlyHandle("neon:fake-connect", async () => {
    // Call handleNeonOAuthReturn with fake data, running it through the
    // connection flow machine so an active flow (started by the connector's
    // Connect click) advances just like a real dyad://neon-oauth-return.
    // Tests may call this without starting a flow, so this trusted test-only
    // producer may still write when nothing is awaiting a return.
    const outcome = await runOAuthReturnExchange(
      "neon",
      () => {
        handleNeonOAuthReturn({
          token: "fake-neon-access-token",
          refreshToken: "fake-neon-refresh-token",
          expiresIn: 3600, // 1 hour
        });
      },
      { allowUnclaimedExchange: true },
    );
    if (!outcome.ok && !outcome.claimed) {
      throw outcome.error;
    }
    logger.info("Called handleNeonOAuthReturn with fake data during testing.");
  });
}
