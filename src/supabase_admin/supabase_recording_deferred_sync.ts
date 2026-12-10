import log from "electron-log";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { activeRecordings } from "@/ipc/services/recording_registry";
import { readSettings } from "@/main/settings";
import { getDyadAppPath } from "@/paths/paths";

const logger = log.scope("supabase_recording_deferred_sync");

/** What a refused deployment would have synced. */
export interface DeferredSupabaseFunctionSync {
  supabaseProjectId: string;
  organizationSlug: string | null;
  /** Functions to reconcile; `undefined` means every local function. */
  functionNames?: readonly string[];
  sharedModulesChanged?: boolean;
  sharedModulePaths?: readonly string[];
  /**
   * Whether the sync may delete deployed functions the app's folder lacks
   * beyond the named ones (subject to the user's keep-extra-functions
   * setting). Defaults to true. False when other chats' worktrees may have
   * deployed functions the folder does not have yet.
   */
  pruneDanglingFunctions?: boolean;
}

interface PendingSync {
  supabaseProjectId: string;
  organizationSlug: string | null;
  allFunctions: boolean;
  functionNames: Set<string>;
  sharedModulesChanged: boolean;
  sharedModulePaths: Set<string>;
  /** False once any deferred sync asked not to prune. */
  pruneDanglingFunctions: boolean;
}

const pendingByApp = new Map<number, PendingSync>();

/**
 * Thrown instead of deploying while a recording holds the app's
 * `supabase-functions` claim. The work is not lost: it is registered here and
 * reconciled once the recording's claims are released.
 */
export class SupabaseFunctionSyncDeferredError extends DyadError {
  constructor() {
    super(
      "A recording session is active, so Dyad will deploy this Supabase function change after the recording ends.",
      DyadErrorKind.Precondition,
    );
    this.name = "SupabaseFunctionSyncDeferredError";
  }
}

export function isSupabaseFunctionSyncDeferred(
  error: unknown,
): error is SupabaseFunctionSyncDeferredError {
  return error instanceof SupabaseFunctionSyncDeferredError;
}

/**
 * Register a function sync to run after the app's active recording ends.
 * Returns false when no recording session is active. Must be called in the
 * same synchronous step as the deployment admission it replaces.
 */
export function deferSupabaseFunctionSyncForRecording(
  appId: number,
  sync: DeferredSupabaseFunctionSync,
): boolean {
  const recording = activeRecordings.get(appId);
  if (!recording) return false;

  let pending = pendingByApp.get(appId);
  if (pending && pending.supabaseProjectId !== sync.supabaseProjectId) {
    // The project changed mid-recording; the earlier target is stale.
    pending = undefined;
  }
  if (!pending) {
    pending = {
      supabaseProjectId: sync.supabaseProjectId,
      organizationSlug: sync.organizationSlug,
      allFunctions: false,
      functionNames: new Set(),
      sharedModulesChanged: false,
      sharedModulePaths: new Set(),
      pruneDanglingFunctions: true,
    };
    pendingByApp.set(appId, pending);
    // `done` settles after the session releases its coordinator claims.
    void recording.done.then(() => flushDeferredSupabaseFunctionSync(appId));
  }
  if (sync.functionNames === undefined) {
    pending.allFunctions = true;
  } else {
    for (const name of sync.functionNames) pending.functionNames.add(name);
  }
  if (sync.sharedModulesChanged) pending.sharedModulesChanged = true;
  for (const modulePath of sync.sharedModulePaths ?? []) {
    pending.sharedModulePaths.add(modulePath);
  }
  // A merged sync prunes only if every deferred caller allowed it: one that
  // did not (a worktree resync) knows other chats may need those functions.
  if (sync.pruneDanglingFunctions === false) {
    pending.pruneDanglingFunctions = false;
  }
  logger.info(
    `Deferred Supabase function sync for app ${appId} until its recording ends`,
  );
  return true;
}

/** Reconcile what recordings deferred: deploy what exists, delete the rest. */
export async function flushDeferredSupabaseFunctionSync(
  appId: number,
): Promise<void> {
  const pending = pendingByApp.get(appId);
  if (!pending) return;
  pendingByApp.delete(appId);
  try {
    // Imported lazily: both Supabase modules import the management client,
    // which imports this one, and the database stays out of its load path.
    const [utils, { reconcileSupabaseFunctions }, { db }, { apps }, { eq }] =
      await Promise.all([
        import("./supabase_utils"),
        import("./supabase_function_reconcile"),
        import("@/db"),
        import("@/db/schema"),
        import("drizzle-orm"),
      ]);
    const app = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
    if (!app || app.supabaseProjectId !== pending.supabaseProjectId) {
      logger.info(
        `Skipping deferred Supabase function sync for app ${appId}: its project changed`,
      );
      return;
    }
    const appPath = getDyadAppPath(app.path);
    const skipPruneEdgeFunctions =
      readSettings().skipPruneEdgeFunctions ?? false;
    const errors = pending.allFunctions
      ? await utils.deployAllSupabaseFunctions({
          appId,
          appPath,
          supabaseProjectId: pending.supabaseProjectId,
          supabaseOrganizationSlug: pending.organizationSlug,
          skipPruneEdgeFunctions:
            skipPruneEdgeFunctions || !pending.pruneDanglingFunctions,
        })
      : await reconcileSupabaseFunctions({
          appId,
          supabaseProjectId: pending.supabaseProjectId,
          organizationSlug: pending.organizationSlug,
          skipPruneEdgeFunctions,
          pruneDanglingFunctions: pending.pruneDanglingFunctions,
          functionNames: [...pending.functionNames],
          sharedModulesChanged: pending.sharedModulesChanged,
          sharedModulePaths: [...pending.sharedModulePaths],
        });
    if (errors.length > 0) {
      logger.warn(
        `Deferred Supabase function sync for app ${appId} had errors: ${errors.join(", ")}`,
      );
      await reportDeferredSyncFailure(appId, errors.join(", "));
    }
  } catch (error) {
    // A newer recording defers again through the same admission path.
    if (isSupabaseFunctionSyncDeferred(error)) return;
    logger.error(
      `Deferred Supabase function sync failed for app ${appId}`,
      error,
    );
    await reportDeferredSyncFailure(appId, String(error));
  }
}

/**
 * The user was told this deploy would happen after the recording, so a
 * failure must reach them rather than only the logs.
 */
async function reportDeferredSyncFailure(
  appId: number,
  detail: string,
): Promise<void> {
  try {
    const { windowRegistry } =
      await import("@/window_infrastructure/main/window_registry");
    const target = windowRegistry.routePresentation({
      effect: "ordinary",
      entity: { kind: "app", id: appId },
    });
    if (!target) return;
    windowRegistry.endpointForSession(target)?.send("toast:error", {
      message: `Dyad couldn't deploy the Supabase function changes made during the recording: ${detail}. Use "Redeploy edge functions" in the Supabase panel to sync them.`,
      persist: true,
      toastId: `supabase-deferred-sync-${appId}`,
    });
  } catch (error) {
    logger.warn(
      `Failed to report deferred Supabase function sync failure for app ${appId}`,
      error,
    );
  }
}

export function resetDeferredSupabaseFunctionSyncForTests() {
  pendingByApp.clear();
}
