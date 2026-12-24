import log from "electron-log";
import { db } from "../../db";
import { eq } from "drizzle-orm";
import { apps } from "../../db/schema";
import {
  createSupabaseProject,
  getSupabaseClientForOrganization,
  listSupabaseBranches,
  getOrganizationDetails,
  getOrganizationMembers,
  classifyManagementApiError,
} from "../../supabase_admin/supabase_management_client";
import {
  deleteSupabaseSelfHostedInstance,
  getSupabaseSelfHostedInstance,
  insertSupabaseSelfHostedInstance,
  isSupabaseSelfHostedProject,
  listLinkedApps,
  listSupabaseSelfHostedInstances,
  type SupabaseSelfHostedSsh,
} from "../../supabase_admin/supabase_self_hosted_store";
import { checkSupabaseSelfHostedSsh } from "../../supabase_admin/supabase_self_hosted_functions";
import { listPendingSupabaseSelfHostedFunctionUpdates } from "../../supabase_admin/supabase_self_hosted_function_updates";
import { getSupabaseSelfHostedEmailStatus } from "../../supabase_admin/supabase_self_hosted_email";
import {
  importCoolifySupabaseService,
  listCoolifySupabaseServices,
  readCoolifyServerKey,
} from "../../supabase_admin/supabase_self_hosted_coolify_import";
import { getClient as getCoolifyClient } from "@/coolify_deploy/store";
import {
  checkSupabaseSelfHostedInstance,
  normalizeSupabaseSelfHostedUrl,
} from "../../supabase_admin/supabase_self_hosted_client";
import {
  canReadSupabaseLogs,
  clearSupabaseLogCacheForOrganization,
  describeSupabaseLogError,
  getAppEdgeFunctionLogs,
  isAppStillLinkedTo,
  isSupabaseLogAuthError,
} from "../../supabase_admin/supabase_edge_logs_service";
import { EDGE_LOGS_POLL_MAX_LOOKBACK_MS } from "../../shared/supabase_edge_logs";
import { deployAllSupabaseFunctions } from "../../supabase_admin/supabase_utils";
import {
  detectLegacyAppKey,
  switchAppToPublishableKey,
} from "../../supabase_admin/supabase_app_key";
import { getDyadAppPath } from "../../paths/paths";
import { createTypedHandler } from "./base";
import { createAppOperationHandler } from "../utils/app_mutation_lock";
import {
  appOperationCoordinator,
  readAppResource,
} from "../services/app_operation_coordinator";
import { createTestOnlyLoggedHandler } from "./safe_handle";
import { readSettings, writeSettings } from "../../main/settings";
import {
  SUPABASE_PROJECT_CREATED_BUT_UNLINKED,
  supabaseContracts,
} from "../types/supabase";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { assertNoNeonProject } from "../utils/neon_utils";
import { runOAuthReturnExchange } from "./connection_flow_handlers";
import { IS_TEST_BUILD } from "../utils/test_utils";
import { safeSend } from "../utils/safe_sender";
import { SupabaseManagementAPIError } from "@dyad-sh/supabase-management-js";
import { isRateLimitError } from "../utils/retryWithRateLimit";
import { isGenericFetchFailedError } from "@/lib/posthogTelemetry";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import { isRecordingActive } from "../services/recording_registry";

// Self-hosted instance ids are UUIDs; Cloud project refs never are.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertSelfHostedEnabled(): void {
  if (!readSettings().enableSupabaseSelfHosted) {
    throw new DyadError(
      "Turn on self-hosted Supabase in Settings > Experiments first.",
      DyadErrorKind.Precondition,
    );
  }
}

/** Importing from Coolify also needs the Coolify experiment. */
function assertCoolifyImportEnabled(): void {
  assertSelfHostedEnabled();
  if (!readSettings().enableOwnServerDeployment) {
    throw new DyadError(
      "Turn on deployment to your own server in Settings > Experiments to import from Coolify.",
      DyadErrorKind.Precondition,
    );
  }
}

const logger = log.scope("supabase_handlers");
const testOnlyHandle = createTestOnlyLoggedHandler(logger);

/**
 * Projects created for an app that were never linked to it, by app id. Null
 * when Supabase accepted the create without returning a ref. The app row cannot
 * record this — writing it is what failed — so it is held here instead, to
 * refuse the retry that would otherwise mint a second project the user is
 * billed for and has no record of. Dropped when the app is linked, and not
 * before: see the refusal itself for why one refusal is not enough.
 */
export const unlinkedProjectsByApp = new Map<number, string | null>();

function hasCreatedButUnlinkedCode(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code ===
    SUPABASE_PROJECT_CREATED_BUT_UNLINKED
  );
}

/**
 * A project exists that this app is not pointed at. Peer windows have to be
 * told, because the contract's own invalidations are published only once a
 * handler resolves and every caller of this is about to throw.
 */
function recordUnlinkedProject(
  appId: number,
  projectId: string | null,
  event: { sender: Electron.WebContents },
) {
  unlinkedProjectsByApp.set(appId, projectId);
  queryInvalidationBus.publish(
    [{ family: "provider-status", provider: "supabase" }],
    {
      originEndpoint: event.sender,
      // The mutation's own onError refreshes it in the acting window, same as
      // the success path claims.
      originHandledScopes: [
        { family: "provider-status", provider: "supabase" },
      ],
    },
  );
}

/**
 * A 4xx here is the user's to fix — most often an organization out of project
 * slots — and carries Supabase's own explanation, so it must not be reported as
 * an upstream exception. `classifyManagementApiError` would call every 403 an
 * auth problem and tell them to reconnect their account. See
 * `rules/dyad-errors.md` for which kinds reach PostHog.
 */
function classifyCreateProjectError(error: unknown): unknown {
  if (isDyadError(error)) {
    return error;
  }
  // Before the SupabaseManagementAPIError branch: an exhausted 429 is rethrown
  // as a RateLimitError, so a status check inside that branch never sees it.
  if (isRateLimitError(error)) {
    return new DyadError(
      error instanceof Error ? error.message : String(error),
      DyadErrorKind.RateLimited,
    );
  }
  if (error instanceof SupabaseManagementAPIError) {
    const status = error.response.status;
    if (status === 401) {
      return classifyManagementApiError(error, "create a Supabase project");
    }
    if (status >= 400 && status < 500) {
      return new DyadError(error.message, DyadErrorKind.Precondition);
    }
    return new DyadError(
      `Couldn't create the Supabase project: ${error.message}`,
      DyadErrorKind.External,
    );
  }
  // A bare network failure is passed through untouched, because that is how it
  // is recognised: the telemetry filter matches on the name and message, so
  // wrapping it would report every create attempted offline as an exception.
  if (
    error instanceof Error &&
    isGenericFetchFailedError(error.name, error.message)
  ) {
    return error;
  }
  return new DyadError(
    `Couldn't create the Supabase project: ${error instanceof Error ? error.message : error}`,
    DyadErrorKind.External,
  );
}

export function registerSupabaseHandlers() {
  // List all connected Supabase organizations with details
  createTypedHandler(supabaseContracts.listOrganizations, async () => {
    const settings = readSettings();
    const organizations = settings.supabase?.organizations ?? {};

    const results: Array<{
      organizationSlug: string;
      name?: string;
      ownerEmail?: string;
    }> = [];

    for (const organizationSlug of Object.keys(organizations)) {
      try {
        // Fetch organization details and members in parallel
        const [details, members] = await Promise.all([
          getOrganizationDetails(organizationSlug),
          getOrganizationMembers(organizationSlug),
        ]);

        // Find the owner from members
        const owner = members.find((m) => m.role === "Owner");

        results.push({
          organizationSlug,
          name: details.name,
          ownerEmail: owner?.email,
        });
      } catch (error) {
        // If we can't fetch details, still include the org with just the ID
        logger.error(
          `Failed to fetch details for organization ${organizationSlug}:`,
          error,
        );
        results.push({ organizationSlug });
      }
    }

    return results;
  });

  // Delete a Supabase organization connection
  createTypedHandler(
    supabaseContracts.deleteOrganization,
    async (_, params) => {
      const { organizationSlug } = params;
      const settings = readSettings();
      const organizations = { ...settings.supabase?.organizations };

      if (!organizations[organizationSlug]) {
        throw new DyadError(
          `Supabase organization ${organizationSlug} not found`,
          DyadErrorKind.NotFound,
        );
      }

      delete organizations[organizationSlug];

      writeSettings({
        supabase: {
          ...settings.supabase,
          organizations,
        },
      });
      clearSupabaseLogCacheForOrganization(organizationSlug);

      logger.info(`Deleted Supabase organization ${organizationSlug}`);
    },
  );

  // List all projects from all connected organizations
  createTypedHandler(supabaseContracts.listAllProjects, async () => {
    const settings = readSettings();
    const organizations = settings.supabase?.organizations ?? {};
    if (IS_TEST_BUILD) {
      // Only the project that already exists. Listing the created one here too
      // would put a project in the selector that nothing created, which an E2E
      // could link without ever exercising the create flow.
      return Object.keys(organizations).map((organizationSlug) => ({
        id: "fake-project-id",
        name: "Fake Supabase Project",
        region: "us-east-1",
        organizationSlug,
      }));
    }

    const allProjects: Array<{
      id: string;
      name: string;
      region: string;
      organizationSlug: string;
    }> = [];

    for (const organizationSlug of Object.keys(organizations)) {
      try {
        const client = await getSupabaseClientForOrganization(organizationSlug);
        const projects = await client.getProjects();

        if (projects) {
          for (const project of projects) {
            allProjects.push({
              id: project.id,
              name: project.name,
              region: project.region,
              // The slug being iterated, not the one the response carries:
              // credentials are keyed by slug, and this gets written to the app
              // when a project is picked. A canonical id here would leave the
              // app unable to authenticate against its own project.
              organizationSlug,
            });
          }
        }
      } catch (error) {
        logger.error(
          `Failed to fetch projects for organization ${organizationSlug}:`,
          error,
        );
        // Continue with other organizations even if one fails
      }
    }

    return allProjects;
  });

  // Holds `provider` for the same reason setAppProject does: the link it writes
  // is what the key switch reads. That also covers a double-submit — the second
  // call reads an app row that already has a project and is refused below.
  createTypedHandler(
    supabaseContracts.createProject,
    createAppOperationHandler(
      "create-supabase-project",
      ["provider", "supabase-functions"],
      async (event, params) => {
        const { appId, name, organizationSlug, region } = params;
        // Fail before creating, rather than orphaning a project the user then
        // has to go delete.
        await assertNoNeonProject(appId);

        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!app) {
          throw new DyadError(
            `App ${appId} not found.`,
            DyadErrorKind.NotFound,
          );
        }
        // Repointing is the selector's job; creating on top of an existing link
        // would strand the project the user already had. Neon's create guards
        // against its own provider the same way.
        if (app.supabaseProjectId) {
          throw new DyadError(
            "This app is already connected to a Supabase project. Disconnect it first.",
            DyadErrorKind.Precondition,
          );
        }
        // The check above cannot see a project whose link write failed — that
        // write is what failed — so on its own it lets a queued or repeated
        // create mint another one. Every attempt after the first would be a new
        // project the user is billed for and has no record of.
        // Held until the app is linked rather than spent on the first refusal.
        // The operation lock queues concurrent creates, so a double-click sends
        // a second one that arrives here on its own: consuming the record there
        // would leave the user's deliberate retry — the click after they read
        // the message — unguarded, which is the click this exists to stop.
        // Linking any project releases it, so a user who deleted the stranded
        // one still has a way out.
        if (unlinkedProjectsByApp.has(appId)) {
          const stranded = unlinkedProjectsByApp.get(appId);
          throw new DyadError(
            // Both branches name the escape for someone who has deleted the
            // stranded project, and any project releases the record — so
            // selecting one they already have comes before making another.
            stranded
              ? `Supabase project ${stranded} was created for this app but couldn't be linked. Select it from the project list to finish connecting. If you have deleted it, select another project, or create one in your Supabase dashboard if you have none left.`
              : "A Supabase project was already created for this app but couldn't be linked. Check your Supabase dashboard, then select a project from the list. Create one there first if you have none.",
            DyadErrorKind.Precondition,
          );
        }

        let project;
        try {
          project = await createSupabaseProject({
            name: name.trim(),
            organizationSlug,
            region,
          });
        } catch (error) {
          const classified = classifyCreateProjectError(error);
          // Supabase answered 2xx without a ref: a project may well exist, so
          // this is the same situation as a failed link, minus the id. The
          // message the client threw names the raw body, which is worth logging
          // and useless to the user, so it is replaced rather than shown.
          if (hasCreatedButUnlinkedCode(classified)) {
            logger.error(
              `Supabase accepted a create for app ${appId} without returning a ref`,
              classified,
            );
            recordUnlinkedProject(appId, null, event);
            const unnamed = new DyadError(
              "Supabase accepted the project but didn't say which one it created. Check your Supabase dashboard before trying again.",
              DyadErrorKind.External,
            );
            (unnamed as DyadError & { code: string }).code =
              SUPABASE_PROJECT_CREATED_BUT_UNLINKED;
            throw unnamed;
          }
          throw classified;
        }

        // The project exists by now, so a failure here leaves it unlinked
        // rather than uncreated — the next click should be "select it", not
        // "create another".
        try {
          await db
            .update(apps)
            .set({
              supabaseProjectId: project.id,
              supabaseParentProjectId: null,
              supabaseOrganizationSlug: project.organizationSlug,
            })
            .where(eq(apps.id, appId));
        } catch (error) {
          recordUnlinkedProject(appId, project.id, event);
          // The database error is logged, not interpolated: it can carry SQL,
          // parameters and local paths, and `rules/dyad-errors.md` treats the
          // main-to-renderer projection as a security boundary. The project ref
          // is the user's own and is the actionable part, so it stays.
          logger.error(
            `Created Supabase project ${project.id} but couldn't link it to app ${appId}`,
            error,
          );
          const unlinked = new DyadError(
            `Created Supabase project ${project.id} but couldn't link it to this app. Select it from the project list to finish connecting.`,
            DyadErrorKind.Internal,
          );
          // The kind is the catch-all for bugs, so it cannot identify this
          // failure on its own. The code is what the renderer matches on.
          (unlinked as DyadError & { code: string }).code =
            SUPABASE_PROJECT_CREATED_BUT_UNLINKED;
          throw unlinked;
        }

        const { reconcileRunningSupabasePreview } =
          await import("../services/app_runtime_service");
        await reconcileRunningSupabasePreview(appId);

        logger.info(
          `Created Supabase project ${project.id} (${project.status}) and associated it with app ${appId}`,
        );
        return project;
      },
      "create a Supabase project",
    ),
  );

  createTypedHandler(supabaseContracts.listSelfHostedInstances, async () =>
    listSupabaseSelfHostedInstances(),
  );

  createTypedHandler(
    supabaseContracts.listCoolifySupabaseServices,
    async () => {
      assertCoolifyImportEnabled();
      return listCoolifySupabaseServices(getCoolifyClient());
    },
  );

  createTypedHandler(
    supabaseContracts.importCoolifySupabaseService,
    async (_, { serviceUuid }) => {
      assertCoolifyImportEnabled();
      return importCoolifySupabaseService({
        client: getCoolifyClient(),
        coolifyInstanceUrl: readSettings().coolify?.instanceUrl ?? "",
        serviceUuid,
      });
    },
  );

  createTypedHandler(
    supabaseContracts.getSelfHostedEmailStatus,
    async (_, { projectId }) => {
      const instance = getSupabaseSelfHostedInstance(projectId);
      if (!instance) {
        throw new DyadError(
          "That self-hosted Supabase instance no longer exists.",
          DyadErrorKind.NotFound,
        );
      }
      return getSupabaseSelfHostedEmailStatus(instance);
    },
  );

  createTypedHandler(
    supabaseContracts.listPendingSelfHostedFunctionUpdates,
    async (_, { projectId }) =>
      listPendingSupabaseSelfHostedFunctionUpdates(projectId),
  );

  createTypedHandler(
    supabaseContracts.addSelfHostedInstance,
    async (_, params) => {
      assertSelfHostedEnabled();
      const url = normalizeSupabaseSelfHostedUrl(params.url);
      if (!url) {
        throw new DyadError(
          "Enter the instance's API URL, starting with http:// or https://.",
          DyadErrorKind.Validation,
        );
      }
      let studioUrl: string | null = null;
      if (params.studioUrl) {
        studioUrl = normalizeSupabaseSelfHostedUrl(params.studioUrl);
        if (!studioUrl) {
          throw new DyadError(
            "Enter the Studio URL starting with http:// or https://, or leave it empty.",
            DyadErrorKind.Validation,
          );
        }
      }
      await checkSupabaseSelfHostedInstance({
        url,
        anonKey: params.anonKey,
        serviceKey: params.serviceKey,
      });
      let ssh: SupabaseSelfHostedSsh | null = null;
      if (params.ssh) {
        const { host, port, username, coolifyKeyUuid } = params.ssh;
        let privateKey = params.ssh.privateKey;
        if (coolifyKeyUuid) {
          // An imported key is read here so it never reaches the renderer.
          assertCoolifyImportEnabled();
          privateKey = await readCoolifyServerKey(
            getCoolifyClient(),
            coolifyKeyUuid,
          );
        }
        const sshInput = {
          host,
          port,
          username,
          // ssh2 wants the key's final newline, which trimming removed.
          privateKey: `${privateKey}\n`,
        };
        ssh = {
          ...sshInput,
          ...(await checkSupabaseSelfHostedSsh({
            url,
            anonKey: params.anonKey,
            ssh: sshInput,
          })),
        };
      }
      const instance = await insertSupabaseSelfHostedInstance({
        name: params.name,
        url,
        studioUrl,
        anonKey: params.anonKey,
        serviceKey: params.serviceKey,
        ssh,
      });
      logger.info(`Added self-hosted Supabase instance ${instance.id}`);
      return { instance };
    },
  );

  createTypedHandler(
    supabaseContracts.removeSelfHostedInstance,
    async (_, { id }) => {
      // The renderer asked the user to confirm these. Nothing here contacts
      // the instance, so this works after its server is gone.
      const linked = listLinkedApps(id);
      // Check every app first so a refusal can't leave some disconnected.
      const recording = linked.filter((app) => isRecordingActive(app.id));
      if (recording.length > 0) {
        throw new DyadError(
          `Stop recording in ${recording.map((app) => app.name).join(", ")} before removing this instance.`,
          DyadErrorKind.Conflict,
        );
      }
      for (const app of linked) {
        await disconnectSupabaseProject(app.id);
      }
      queryInvalidationBus.publish(
        linked.map((app) => ({ family: "app" as const, appId: app.id })),
      );
      await deleteSupabaseSelfHostedInstance(id);
      logger.info(`Removed self-hosted Supabase instance ${id}`);
    },
  );

  // List branches for a Supabase project (database branches)
  createTypedHandler(supabaseContracts.listBranches, async (_, params) => {
    const { projectId, organizationSlug } = params;
    const branches = await listSupabaseBranches({
      supabaseProjectId: projectId,
      organizationSlug: organizationSlug ?? null,
    });
    return branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      isDefault: branch.is_default,
      projectRef: branch.project_ref,
      parentProjectRef: branch.parent_project_ref,
    }));
  });

  // Background polling of Edge Function logs. Reads through the same cache as
  // the agent's read_logs tool, so polls and agent reads share fetches. The
  // renderer only calls this while the polling setting is on.
  createTypedHandler(supabaseContracts.getEdgeLogs, async (_, params) => {
    const { projectId, timestampStart, appId, organizationSlug } = params;
    const now = Date.now();
    const target = {
      appId,
      projectId,
      organizationSlug: organizationSlug ?? null,
    };
    // A poll scheduled before the app was relinked, or its organization was
    // disconnected, must not fetch, or label as this app's, those logs.
    if (
      !canReadSupabaseLogs(
        readSettings(),
        target.projectId,
        target.organizationSlug,
      ) ||
      !(await isAppStillLinkedTo(target))
    ) {
      return { entries: [] };
    }
    const start = Math.min(
      now - 1,
      Math.max(
        timestampStart ?? now - EDGE_LOGS_POLL_MAX_LOOKBACK_MS,
        now - EDGE_LOGS_POLL_MAX_LOOKBACK_MS,
      ),
    );
    const result = await getAppEdgeFunctionLogs({
      target,
      start,
      end: now,
    });
    if (result.associationChanged) return { entries: [] };
    if (result.missingRanges.length === 0) return { entries: result.entries };
    // Available rows are always delivered, so a busy window that keeps
    // reaching a limit still shows its newest logs.
    if (!result.error) {
      // Page or row limits, not a failure. Retrying would page down from the
      // newest rows again, or refetch rows the cache just trimmed, on every
      // poll without reaching the gap, so the gap is skipped instead.
      return {
        entries: result.entries,
        warning:
          "This project produced more Supabase Edge Function logs than the console fetches at once, so some older ones are not shown. Ask the agent to read the logs for that time window to see them.",
      };
    }
    // A provider failure: keep the gap in the next bounded poll window. An
    // auth failure's own message already says how to fix it.
    const authFailed = isSupabaseLogAuthError(result.error);
    return {
      entries: result.entries,
      retryFrom: Math.min(...result.missingRanges.map((range) => range.start)),
      warning: authFailed
        ? describeSupabaseLogError(result.error)
        : `Some Supabase Edge Function logs could not be fetched (${describeSupabaseLogError(result.error)}). Available logs are shown; missing logs from the last ten minutes will be retried.`,
      authFailed,
    };
  });

  // Set app project - links a Dyad app to a Supabase project.
  // Provider ownership serializes this with the key switch, which reads this
  // association and writes the matching key into the app's source. Repointing
  // mid-switch would leave the client holding the previous project's key.
  createTypedHandler(
    supabaseContracts.setAppProject,
    createAppOperationHandler(
      "set-supabase-project",
      ["provider", "supabase-functions"],
      async (_, params) => {
        const { projectId, appId, parentProjectId, organizationSlug } = params;
        await assertNoNeonProject(appId);
        if (projectId && UUID_PATTERN.test(projectId)) {
          // Apps already linked keep working while the experiment is off,
          // but new links need it on.
          assertSelfHostedEnabled();
          if (!isSupabaseSelfHostedProject(projectId)) {
            throw new DyadError(
              "That self-hosted Supabase instance no longer exists. Choose another instance.",
              DyadErrorKind.NotFound,
            );
          }
        }
        await db
          .update(apps)
          .set({
            supabaseProjectId: projectId,
            supabaseParentProjectId: parentProjectId,
            supabaseOrganizationSlug: organizationSlug,
          })
          .where(eq(apps.id, appId));
        // Only once a project is actually written: `projectId` is nullable on
        // this contract, and a call that leaves the app unlinked has not
        // resolved anything the create guard is holding.
        if (projectId) {
          unlinkedProjectsByApp.delete(appId);
        }
        const { reconcileRunningSupabasePreview } =
          await import("../services/app_runtime_service");
        await reconcileRunningSupabasePreview(appId);

        logger.info(
          `Associated app ${appId} with Supabase project ${projectId} (organization: ${organizationSlug})${parentProjectId ? ` and parent project ${parentProjectId}` : ""}`,
        );
      },
      // A recording holds `provider` for its whole session, so this would sit
      // in Settings with a spinner and no explanation until the user ends the
      // recording or the 30-minute cap expires.
      "connect a Supabase project",
    ),
  );

  // Unset app project - removes the link between a Dyad app and a Supabase
  // project. This legacy contract spells the app id `app`, so it declares the
  // provider operation directly rather than using createAppOperationHandler.
  createTypedHandler(supabaseContracts.unsetAppProject, async (_, params) => {
    await disconnectSupabaseProject(params.app);
  });

  // Does this app still authenticate with the project's legacy anon key?
  createTypedHandler(
    supabaseContracts.detectLegacyAppKey,
    async (_, { appId }) => {
      const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
      // An app with no Supabase project has nothing to check. Reporting
      // "no legacy key" beats throwing: the caller only wants to know whether
      // to offer the switch.
      if (!app?.supabaseProjectId) {
        return { hasLegacyKey: false };
      }
      const legacy = await detectLegacyAppKey({
        appPath: getDyadAppPath(app.path),
        projectId: app.supabaseProjectId,
        organizationSlug: app.supabaseOrganizationSlug,
      });
      return { hasLegacyKey: !!legacy };
    },
  );

  // Swap an app's generated client off the legacy anon key it was created with.
  // This is a read-modify-write of the app's source, so it owns both provider
  // state and the repository alongside a stable app-path read.
  createTypedHandler(
    supabaseContracts.switchAppToPublishableKey,
    createAppOperationHandler(
      "switch-supabase-publishable-key",
      [readAppResource("app-path"), "provider", "repository"],
      async (_, { appId }) => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!app) {
          throw new DyadError(
            `App ${appId} not found.`,
            DyadErrorKind.NotFound,
          );
        }
        if (!app.supabaseProjectId) {
          throw new DyadError(
            `App ${appId} is not connected to a Supabase project.`,
            DyadErrorKind.Precondition,
          );
        }
        try {
          const outcome = await switchAppToPublishableKey({
            appPath: getDyadAppPath(app.path),
            projectId: app.supabaseProjectId,
            organizationSlug: app.supabaseOrganizationSlug,
          });
          return { outcome };
        } catch (error) {
          // The switch re-checks the key against the Management API, so a revoked
          // org token surfaces here. Classify it before it crosses IPC, or the
          // renderer sees an auth problem as an unclassified product exception.
          const classified = classifyManagementApiError(
            error,
            "update this app's API key",
          );
          if (isDyadError(classified)) {
            throw classified;
          }
          // Everything classifyManagementApiError doesn't recognise — a Supabase
          // 5xx, a `fetch failed` TypeError, an fs error the rewrite couldn't
          // classify — would otherwise reach the renderer as a bare Error with no
          // kind to branch on, and be reported as an unclassified product
          // exception (`rules/dyad-errors.md`).
          throw new DyadError(
            `Couldn't update this app's Supabase API key: ${classified instanceof Error ? classified.message : classified}`,
            DyadErrorKind.External,
          );
        }
      },
      // Both `provider` and `repository` are a recording's for its whole
      // session, so this would sit in Settings with a spinner and no
      // explanation until the session ends or the 30-minute cap expires.
      "switch this app's Supabase API key",
    ),
  );

  createTypedHandler(
    supabaseContracts.redeployAllFunctions,
    createAppOperationHandler(
      "redeploy-all-supabase-functions",
      [
        readAppResource("app-path"),
        "provider",
        readAppResource("repository"),
        "supabase-functions",
      ],
      async (event, { appId, operationId }, operation) => {
        const app = await db.query.apps.findFirst({
          where: eq(apps.id, appId),
        });
        if (!app) {
          throw new DyadError(
            `App ${appId} not found.`,
            DyadErrorKind.NotFound,
          );
        }
        if (!app.supabaseProjectId) {
          throw new DyadError(
            `App ${appId} is not connected to a Supabase project.`,
            DyadErrorKind.Precondition,
          );
        }

        let summary = { functionCount: 0, prunedFunctionNames: [] as string[] };
        const settings = readSettings();
        const errors = await deployAllSupabaseFunctions({
          appPath: getDyadAppPath(app.path),
          supabaseProjectId: app.supabaseProjectId,
          supabaseOrganizationSlug: app.supabaseOrganizationSlug ?? null,
          skipPruneEdgeFunctions: settings.skipPruneEdgeFunctions ?? false,
          onSnapshotCaptured: () =>
            operation.releaseResources(["repository", "provider"]),
          onSummary: (nextSummary) => {
            summary = nextSummary;
          },
          onProgress: (progress) => {
            safeSend(event.sender, "supabase:redeploy-progress", {
              ...progress,
              appId,
              operationId,
            });
          },
        });

        return { ...summary, errors };
      },
      "deploy Supabase functions",
      { allowCompatibleQueueBypass: true },
    ),
  );

  testOnlyHandle(
    "supabase:fake-connect-and-set-project",
    async (
      event,
      { appId, fakeProjectId }: { appId?: number; fakeProjectId: string },
    ) => {
      const fakeOrgId = "fake-org-id";

      // Directly store fake credentials in the organizations map
      // We don't call handleSupabaseOAuthReturn because it attempts a real API call
      // which fails with fake tokens, causing credentials to be stored in legacy format
      // Run the write through the connection flow machine so an active flow
      // (started by the connector's Connect click) advances just like a real
      // dyad://supabase-oauth-return deep link would. Integration tests call
      // this without starting a flow, so this trusted test-only producer may
      // still write when nothing is awaiting a return.
      const outcome = await runOAuthReturnExchange(
        "supabase",
        () => {
          const settings = readSettings();
          const existingOrgs = settings.supabase?.organizations ?? {};
          writeSettings({
            supabase: {
              ...settings.supabase,
              organizations: {
                ...existingOrgs,
                [fakeOrgId]: {
                  accessToken: {
                    value: "fake-access-token",
                  },
                  refreshToken: {
                    value: "fake-refresh-token",
                  },
                  expiresIn: 3600,
                  tokenTimestamp: Math.floor(Date.now() / 1000),
                },
              },
            },
          });
        },
        { allowUnclaimedExchange: true },
      );
      if (!outcome.ok && !outcome.claimed) {
        throw outcome.error;
      }
      logger.info(
        `Stored fake Supabase credentials for organization ${fakeOrgId} for app ${appId} during testing.`,
      );

      if (appId === undefined) return;

      // Set the supabase project for the currently selected app
      await db
        .update(apps)
        .set({
          supabaseProjectId: fakeProjectId,
          supabaseOrganizationSlug: fakeOrgId,
        })
        .where(eq(apps.id, appId));
      logger.info(
        `Set fake Supabase project ${fakeProjectId} for app ${appId} during testing.`,
      );
    },
  );
}

async function disconnectSupabaseProject(app: number): Promise<void> {
  await appOperationCoordinator.run(
    {
      appId: app,
      operation: "unset-supabase-project",
      resources: ["provider", "supabase-functions"],
      // Same reason as the connect above: a recording holds `provider` for
      // its whole session, so this would queue invisibly behind it.
      refuseWhenRecording: "disconnect this app's Supabase project",
    },
    async () => {
      await db
        .update(apps)
        .set({
          supabaseProjectId: null,
          supabaseParentProjectId: null,
          supabaseOrganizationSlug: null,
        })
        .where(eq(apps.id, app));

      const { reconcileRunningSupabasePreview } =
        await import("../services/app_runtime_service");
      await reconcileRunningSupabasePreview(app);

      logger.info(`Removed Supabase project association for app ${app}`);
    },
  );
}
