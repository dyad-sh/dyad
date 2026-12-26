import path from "node:path";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import log from "electron-log";
import type { AgentContext } from "@/pro/main/ipc/handlers/local_agent/tools/types";
import { trackWorkspaceMutation } from "@/pro/main/ipc/handlers/local_agent/tools/tool_invocation";
import {
  scheduleHookGeneratedFileSideEffects,
  tryCollectSupabaseFunctionEntryPoints,
  tryGetGitStateFingerprint,
} from "@/pro/main/ipc/handlers/local_agent/tools/run_pre_commit";
import { deployAllFunctionsIfNeeded } from "@/pro/main/ipc/handlers/local_agent/processors/file_operations";
import { execGit } from "@/ipc/utils/git_utils";
import {
  NATIVE_FILE_EDIT_TOOLS,
  NATIVE_SHELL_TOOLS,
  mayChangeFilesUntracked,
} from "./tool_policy";
import { expandToolPath } from "./tool_paths";

const logger = log.scope("claude_code_native");

/** The commit HEAD points at, or `undefined` before the first commit or when
 * Git cannot tell. */
async function readHead(appPath: string): Promise<string | undefined> {
  try {
    const result = await execGit(
      ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "-q", "HEAD"],
      appPath,
    );
    return result.exitCode === 0
      ? result.stdout.trim() || undefined
      : undefined;
  } catch {
    return undefined;
  }
}

/** Remove `done` from `list` in place (the context's arrays are shared). */
function removeAll(list: string[], done: readonly string[]) {
  const remaining = list.filter((name) => !done.includes(name));
  list.splice(0, list.length, ...remaining);
}

/** A fingerprint of a Supabase function's own files, or `undefined` when
 * they cannot be read. */
export async function functionFingerprint(
  appPath: string,
  name: string,
): Promise<string | undefined> {
  const root = path.join(appPath, "supabase", "functions", name);
  const hash = createHash("sha256");
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() || entry.isSymbolicLink())
        // Each part goes with its length, so text cannot move between a
        // file's name and its contents without changing the fingerprint.
        for (const part of [
          Buffer.from(path.relative(root, full)),
          await readFile(full),
        ])
          hash.update(`${part.length}:`).update(part);
    }
  };
  try {
    await visit(root);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

/** Whether a production build ran this turn, or its setup failed. A build
 * refused before it started leaves no attempt behind. */
function buildRan(ctx: AgentContext): boolean {
  const state = ctx.buildAttemptState;
  return (
    !!state &&
    (state.count > 0 || state.mutationCountAtLastSetupFailure !== undefined)
  );
}

export interface NativeMutationTrackerDeps {
  readHead: typeof readHead;
  fingerprint: typeof tryGetGitStateFingerprint;
  functionEntries: typeof tryCollectSupabaseFunctionEntryPoints;
  scheduleSideEffects: typeof scheduleHookGeneratedFileSideEffects;
  deployFunctions: typeof deployAllFunctionsIfNeeded;
  trackMutation: typeof trackWorkspaceMutation;
  functionFingerprint: typeof functionFingerprint;
}

const defaultDeps: NativeMutationTrackerDeps = {
  readHead,
  fingerprint: tryGetGitStateFingerprint,
  functionEntries: tryCollectSupabaseFunctionEntryPoints,
  scheduleSideEffects: scheduleHookGeneratedFileSideEffects,
  deployFunctions: deployAllFunctionsIfNeeded,
  trackMutation: trackWorkspaceMutation,
  functionFingerprint,
};

/**
 * Bookkeeping for what Claude Code's own tools change.
 *
 * Dyad's tools report their own changes as they make them. Claude Code's
 * tools report nothing, so Dyad asks Git instead: after every edit or shell
 * command, the working tree and HEAD are compared with the last check.
 * That covers any tool, Bash, subagents and commits Claude makes itself.
 *
 * Each distinct change counts as one workspace mutation, so `run_tests` and
 * `run_build` see every fix. Supabase functions that changed are deployed
 * during the turn, as Dyad's `write_file` does, and the outcome is returned
 * for Claude to read; anything that cannot be deployed yet stays queued for
 * the turn's finalizer.
 */
export function createNativeMutationTracker(
  ctx: AgentContext,
  deps: NativeMutationTrackerDeps = defaultDeps,
) {
  const appRoot = path.resolve(ctx.appPath);
  let startHead: string | undefined;
  let startFunctionEntries: Set<string> | undefined;
  /** HEAD plus working-tree fingerprint at the last check. */
  let lastState: string | undefined;
  let lastHead: string | undefined;
  /** The state Dyad's pre-commit tool left, until the next check. */
  let preCommitState: string | undefined;
  /** Set when a tool may have changed files since the last check. */
  let dirty = false;
  /** An edit hook already counted the change the next check will see. */
  let countedSinceCheck = false;
  let flushing: Promise<string | undefined> | undefined;
  const notes: string[] = [];
  /** Fingerprints of the functions this turn deployed, by name. */
  const deployedFingerprints = new Map<string, string>();
  /** Functions this turn removed from Supabase. */
  const deletedFunctions = new Set<string>();
  /** How many changes this tracker has counted. */
  let mutationsCounted = 0;
  const track = (didMutateFile: boolean) => {
    mutationsCounted++;
    deps.trackMutation(ctx, didMutateFile);
  };

  // During a merge repair, edits above a nested app (in the worktree's
  // root) count too, as Dyad's own file tools resolve them there.
  const roots = [appRoot, ctx.repairRepositoryPath]
    .filter((root): root is string => !!root)
    .map((root) => path.resolve(root));
  // Claude Code works in the real path, so it may spell an edit that way
  // when the app folder is reached through a symlink.
  let realRoots: string[] = [];
  const insideApp = (filePath: string) =>
    [...roots, ...realRoots].some((root) => {
      const relative = path.relative(root, path.resolve(appRoot, filePath));
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    });

  const stateOf = (head: string | undefined, fingerprint: string) =>
    `${head ?? ""}:${fingerprint}`;
  const readState = async (phase: "before" | "after") => {
    const [head, fingerprint] = await Promise.all([
      deps.readHead(ctx.appPath),
      deps.fingerprint(ctx.appPath, phase, ctx.abortSignal),
    ]);
    return {
      head,
      state: fingerprint === undefined ? undefined : stateOf(head, fingerprint),
    };
  };

  const flushOnce = async (): Promise<string | undefined> => {
    if (!dirty) return undefined;
    dirty = false;
    const counted = countedSinceCheck;
    countedSinceCheck = false;
    const { head, state } = await readState("after");
    // When Git cannot tell, assume a change: a missed checkpoint or deploy is
    // worse than a redundant one.
    const changed = counted || state === undefined || state !== lastState;
    // Pre-commit stages the files, which changes the state but is no edit,
    // and counts what its hook changed itself.
    const fromPreCommit = state !== undefined && state === preCommitState;
    preCommitState = undefined;
    lastState = state;
    lastHead = head;
    if (!changed) return undefined;
    if (!counted && !fromPreCommit) track(true);
    try {
      const note = await deps.scheduleSideEffects(
        ctx,
        startFunctionEntries,
        [],
        "Claude Code",
        head && startHead && head !== startHead
          ? { sinceCommit: startHead }
          : {},
      );
      if (note) notes.push(note);
      // A function put back as it was when the turn began no longer shows
      // as changed, but its deployment still has the discarded edit, or was
      // removed. One that still exists but cannot be read is queued too, so
      // the deploy reports the problem.
      let existing: Set<string> | undefined;
      const exists = async (name: string) =>
        (existing ??= await deps.functionEntries(ctx.appPath, "after"))?.has(
          name,
        ) ?? false;
      for (const [name, deployed] of deployedFingerprints) {
        if (ctx.pendingFunctionDeploys.includes(name)) continue;
        const current = await deps.functionFingerprint(ctx.appPath, name);
        if (current === deployed) continue;
        if (current === undefined && !(await exists(name))) continue;
        ctx.pendingFunctionDeploys.push(name);
      }
      for (const name of deletedFunctions)
        if (!ctx.pendingFunctionDeploys.includes(name) && (await exists(name)))
          ctx.pendingFunctionDeploys.push(name);
      return note;
    } catch (error) {
      logger.warn("Failed to schedule native file side effects", error);
      return undefined;
    }
  };

  const flush = (): Promise<string | undefined> => {
    if (flushing) {
      if (!dirty) return flushing;
      // The running check may have read Git before the latest change, so
      // that change gets a check of its own.
      return flushing.then(flush, flush);
    }
    flushing = flushOnce().finally(() => {
      flushing = undefined;
    });
    return flushing;
  };

  /**
   * Deploy the Supabase functions changed so far, as `write_file` does in a
   * Dyad-tools turn. Shared-module changes redeploy every function, so they
   * wait for the finalizer, like Dyad's own tools. Returns a line for Claude.
   */
  const deployPending = async (
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (
      !ctx.supabaseProjectId ||
      ctx.allowDeploySideEffects === false ||
      ctx.isSharedModulesChanged
    )
      return undefined;
    // A function stays changed since the turn began after it is deployed, so
    // it is queued again by every later check: skip it while its files are
    // as deployed.
    // A deleted function's deployment is gone, so recreating it with the
    // same files must deploy it again.
    for (const name of ctx.pendingFunctionDeletes ?? [])
      deployedFingerprints.delete(name);
    const fingerprints = new Map<string, string | undefined>();
    for (const name of ctx.pendingFunctionDeploys)
      fingerprints.set(name, await deps.functionFingerprint(ctx.appPath, name));
    const unchanged = ctx.pendingFunctionDeploys.filter((name) => {
      const current = fingerprints.get(name);
      return (
        current !== undefined && deployedFingerprints.get(name) === current
      );
    });
    removeAll(ctx.pendingFunctionDeploys, unchanged);
    const deploys = [...ctx.pendingFunctionDeploys];
    const deletes = [...(ctx.pendingFunctionDeletes ?? [])];
    if (deploys.length === 0 && deletes.length === 0) return undefined;
    // Until this deploy ends, Supabase may run either version: a parallel
    // edit back to the last deployed files must still deploy.
    for (const name of deploys) deployedFingerprints.delete(name);
    const messages: string[] = [];
    const result = await deps.deployFunctions({
      ...ctx,
      // The hook's signal aborts when the CLI exits. A deploy still waiting
      // for a command's claims then stops; the end of the turn deploys it.
      abortSignal: signal
        ? ctx.abortSignal
          ? AbortSignal.any([ctx.abortSignal, signal])
          : signal
        : ctx.abortSignal,
      pendingFunctionDeploys: deploys,
      pendingFunctionDeletes: deletes,
      isSharedModulesChanged: false,
      sharedServerModulePaths: [],
      onXmlComplete: (xml) => {
        messages.push(xml);
        // A stopped turn's message is already saved.
        if (!ctx.abortSignal?.aborted) ctx.onXmlComplete(xml);
      },
    });
    // After a failure, any of them may now run something else, so none is
    // known to match its files.
    if (!result.success || result.partialFailure)
      for (const name of deploys) deployedFingerprints.delete(name);
    if (!result.success)
      return `Dyad could not deploy the changed Supabase functions (${deploys.join(", ")}): ${result.error ?? "unknown error"}. Fix the problem and save the file again; Dyad retries at the end of the turn.`;
    // Some failed, without saying which in a form Dyad can use: keep them
    // all queued so the end of the turn tries again.
    if (result.partialFailure)
      return `Dyad could not deploy every changed Supabase function: ${result.warning} Dyad retries at the end of the turn.`;
    // Deployed: the finalizer has nothing left to do for these, unless a
    // parallel edit changed one while it deployed. That edit's check may
    // already have found the function queued, so it stays queued.
    const changedSince: string[] = [];
    for (const name of deploys) {
      const fingerprint = fingerprints.get(name);
      if (
        fingerprint !== undefined &&
        (await deps.functionFingerprint(ctx.appPath, name)) !== fingerprint
      )
        changedSince.push(name);
    }
    removeAll(
      ctx.pendingFunctionDeploys,
      deploys.filter((name) => !changedSince.includes(name)),
    );
    // A parallel check may have dropped one changed during the deploy.
    for (const name of changedSince)
      if (!ctx.pendingFunctionDeploys.includes(name))
        ctx.pendingFunctionDeploys.push(name);
    for (const name of deploys) {
      const fingerprint = fingerprints.get(name);
      if (fingerprint !== undefined && !changedSince.includes(name))
        deployedFingerprints.set(name, fingerprint);
      // Deleting it later in the turn must remove the deployment too.
      startFunctionEntries?.add(name);
      deletedFunctions.delete(name);
    }
    // A function put back before or during its delete is still the app's:
    // keep tracking it and make sure Supabase has it. When Dyad cannot tell
    // which functions exist, the deletes stay queued: running them again
    // deploys a restored function and skips one that is already gone.
    const present = deletes.length
      ? await deps.functionEntries(ctx.appPath, "after")
      : undefined;
    if (present) {
      for (const name of deletes) {
        if (present.has(name)) {
          if (!ctx.pendingFunctionDeploys.includes(name))
            ctx.pendingFunctionDeploys.push(name);
          continue;
        }
        deletedFunctions.add(name);
        // Deleted, or kept by settings: later checks must not queue it again.
        startFunctionEntries?.delete(name);
      }
      if (ctx.pendingFunctionDeletes)
        removeAll(ctx.pendingFunctionDeletes, deletes);
    }
    const deployed = deploys.length
      ? `Dyad deployed the Supabase function(s) ${deploys.join(", ")}.`
      : "";
    const warning = result.warning ? ` ${result.warning}` : "";
    return `${deployed}${warning}`.trim() || undefined;
  };

  // Parallel hooks deploy one at a time, so an older deploy cannot finish
  // its bookkeeping after a newer one.
  let deploying: Promise<unknown> = Promise.resolve();
  const deployInTurn = (signal?: AbortSignal) => {
    const run = deploying.then(() =>
      // A hook whose call ended while it waited leaves this to the end of
      // the turn.
      signal?.aborted ? undefined : deployPending(signal),
    );
    deploying = run.catch(() => undefined);
    if (!signal) return run;
    // Stop waiting once the call ends; the queue still follows the deploy.
    return Promise.race([
      run,
      new Promise<undefined>((resolve) => {
        if (signal.aborted) resolve(undefined);
        signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
      }),
    ]);
  };

  return {
    /** Capture the turn-start Git state before the CLI starts. */
    async start() {
      const start = await readState("before");
      realRoots = await Promise.all(
        roots.map((root) => realpath(root).catch(() => root)),
      );
      startHead = start.head;
      lastState = start.state;
      lastHead = start.head;
      startFunctionEntries = ctx.supabaseProjectId
        ? await deps.functionEntries(ctx.appPath, "before")
        : undefined;
    },
    /**
     * Called from the PostToolUse hook after a tool succeeded, or from the
     * PostToolUseFailure hook (`failed`). Checks Git and returns anything
     * Claude should read about the side effects (a deploy result or failure),
     * or `undefined`. After a failed command, changed functions are not
     * deployed mid-turn: they may be half-written. The end of the turn
     * deploys them.
     */
    async afterTool(
      toolName: string,
      input: Record<string, unknown>,
      {
        failed = false,
        signal,
      }: { failed?: boolean; signal?: AbortSignal } = {},
    ): Promise<string | undefined> {
      if (NATIVE_FILE_EDIT_TOOLS.has(toolName)) {
        const filePath =
          typeof input.file_path === "string"
            ? input.file_path
            : typeof input.notebook_path === "string"
              ? input.notebook_path
              : undefined;
        if (!filePath || !insideApp(expandToolPath(filePath))) return undefined;
        // Every edit counts, like each Dyad file-tool call does.
        track(true);
        countedSinceCheck = true;
        dirty = true;
      } else if (mayChangeFilesUntracked(toolName)) {
        dirty = true;
      } else {
        return undefined;
      }
      const countedBefore = mutationsCounted;
      const note = await flush();
      // A command can change ignored files or state outside the app that Git
      // cannot see, such as generated code or a local database. Once tests
      // or a build have run, count it anyway, so they can rerun after such a
      // fix. Before that, nothing needs the count, and it would mark a turn
      // that only looked at the app as having changed it.
      if (
        NATIVE_SHELL_TOOLS.has(toolName) &&
        mutationsCounted === countedBefore &&
        (ctx.testRunAttempts?.size || buildRan(ctx))
      )
        track(false);
      if (failed) {
        const waiting = ctx.pendingFunctionDeploys.length
          ? "The command failed, so Dyad did not deploy the changed Supabase functions yet; it deploys them at the end of the turn."
          : undefined;
        return [note, waiting].filter(Boolean).join("\n") || undefined;
      }
      const deployed = await deployInTurn(signal).catch((error) => {
        logger.warn("Failed to deploy native Supabase changes", error);
        return undefined;
      });
      return [note, deployed].filter(Boolean).join("\n") || undefined;
    },
    /** After Dyad's pre-commit tool. It stages the files, which the next
     * check must not count as an edit, and deletes the deployments of the
     * functions its hooks removed: putting one back must deploy it again. */
    async afterPreCommit(): Promise<void> {
      // The tool's own snapshot, not a new one: an edit made since must count.
      const fingerprint = ctx.preCommitGitStateFingerprintAtLastRun;
      preCommitState =
        fingerprint === undefined ? undefined : stateOf(lastHead, fingerprint);
      const known = new Set([
        ...deployedFingerprints.keys(),
        ...(startFunctionEntries ?? []),
      ]);
      if (!known.size) return;
      const present = await deps.functionEntries(ctx.appPath, "after");
      for (const name of known) {
        if (present?.has(name)) continue;
        // Forgetting a deployment can only cause an extra deploy.
        deployedFingerprints.delete(name);
        if (!present) continue;
        deletedFunctions.add(name);
        // Deleted from Supabase: later checks must not delete it again. A
        // failed delete stays queued for the end of the turn.
        if (!ctx.pendingFunctionDeletes?.includes(name))
          startFunctionEntries?.delete(name);
      }
    },
    /** Mark that something the hooks did not observe (a subagent, a tool
     * Dyad does not know) may have changed files. */
    markDirty() {
      dirty = true;
    },
    /** Schedule side effects for everything changed so far. Callers share an
     * in-flight check unless something may have changed since it began. */
    flush,
    notes(): readonly string[] {
      return notes;
    },
  };
}

export type NativeMutationTracker = ReturnType<
  typeof createNativeMutationTracker
>;
