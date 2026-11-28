export interface SupabaseFunctionReconcileTarget {
  appId: number;
  supabaseProjectId: string;
  organizationSlug: string | null;
  /**
   * The user's "keep extra functions" setting. When false, a named function
   * the folder no longer has is deleted from the project.
   */
  skipPruneEdgeFunctions: boolean;
  /**
   * Whether the deploy may also prune every deployed function the folder
   * lacks (subject to `skipPruneEdgeFunctions`), not just the named ones.
   * Off when other chats' worktrees may have deployed functions the app's
   * folder does not have yet.
   */
  pruneDanglingFunctions: boolean;
  functionNames: readonly string[];
  sharedModulesChanged: boolean;
  sharedModulePaths: readonly string[];
}

/**
 * Makes the named functions' deployments match the app's own folder: deploys
 * each one the folder has, plus the ones its changed shared modules affect,
 * and deletes the rest unless the user keeps extra functions. The folder is
 * resolved and checked under the app's deployment admission, so a rename or
 * a main-folder write cannot make a present function look deleted.
 *
 * Returns the errors. Throws `SupabaseFunctionSyncDeferredError` when a
 * recording holds the app: the whole sync is registered to run after it.
 */
export async function reconcileSupabaseFunctions(
  target: SupabaseFunctionReconcileTarget,
): Promise<string[]> {
  // Imported lazily, like the recording sync that also calls this: both
  // Supabase modules import the management client, which imports that one.
  const [utils, client] = await Promise.all([
    import("./supabase_utils"),
    import("./supabase_management_client"),
  ]);
  return client.withSupabaseFunctionDeployment(
    {
      appId: target.appId,
      supabaseProjectId: target.supabaseProjectId,
      operation: "reconcile Supabase functions with the app's folder",
      sync: {
        organizationSlug: target.organizationSlug,
        functionNames: target.functionNames,
        sharedModulesChanged: target.sharedModulesChanged,
        sharedModulePaths: target.sharedModulePaths,
        pruneDanglingFunctions: target.pruneDanglingFunctions,
      },
    },
    async (operation, appPath) => {
      const deploys: string[] = [];
      const missing: string[] = [];
      for (const functionName of target.functionNames) {
        if (await utils.supabaseFunctionEntryExists(appPath, functionName)) {
          deploys.push(functionName);
        } else {
          missing.push(functionName);
        }
      }
      const errors: string[] = [];
      let deletesProcessed = false;
      // Deletes run once the deploy's snapshot is captured (or with no
      // deploy), after the folder's claims are released, like
      // `deployAllFunctionsIfNeeded`. This call already owns deployment, so
      // the nested calls omit `appId`.
      const deleteMissing = async () => {
        if (deletesProcessed) return;
        deletesProcessed = true;
        operation.releaseResources(["repository", "provider"]);
        if (target.skipPruneEdgeFunctions) return;
        for (const functionName of missing) {
          try {
            await client.deleteSupabaseFunction({
              supabaseProjectId: target.supabaseProjectId,
              functionName,
              organizationSlug: target.organizationSlug,
            });
          } catch (error) {
            if ((error as { response?: Response })?.response?.status !== 404) {
              errors.push(`delete ${functionName}: ${error}`);
            }
          }
        }
      };
      if (deploys.length > 0 || target.sharedModulesChanged) {
        try {
          const deployErrors = await utils.deployAffectedSupabaseFunctions({
            appPath,
            supabaseProjectId: target.supabaseProjectId,
            supabaseOrganizationSlug: target.organizationSlug,
            skipPruneEdgeFunctions:
              target.skipPruneEdgeFunctions || !target.pruneDanglingFunctions,
            sharedModulesChanged: target.sharedModulesChanged,
            changedSharedModulePaths: [...target.sharedModulePaths],
            pendingFunctionDeploys: deploys,
            onSnapshotCaptured: deleteMissing,
          });
          errors.push(...deployErrors);
        } catch (error) {
          // Keep the delete results gathered so far.
          errors.push(`deploy: ${error}`);
        }
      }
      // Capture can fail before invoking the callback; deletes still run.
      await deleteMissing();
      return errors;
    },
  );
}
