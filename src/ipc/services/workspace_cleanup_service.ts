import { createHash } from "node:crypto";
import fsSync, { type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import log from "electron-log";
import { workspaceRuntimeId } from "../../../shared/workspace_runtime_id";
import { isIntegrationPending } from "@/workspace_integration/state";
import { execGit, inspectRepositoryHealth } from "@/ipc/utils/git_utils";
import {
  isLinkedWorktreeOf,
  removeLinkedWorktree,
} from "@/ipc/utils/git_worktree_utils";
import {
  isPreviewVisible,
  runningApps,
  stopPreviewForReclamation,
  type ConfirmedWorkspaceShutdown,
} from "@/ipc/utils/process_manager";
import { readAppResource } from "./app_operation_coordinator";
import { chatWorkspaceRegistry } from "./chat_workspace_registry";
import { chatWorkspaceService, readMarker } from "./chat_workspace_service";
import {
  type ChatWorkspaceRow,
  getOriginalAppPath,
  getWorkspaceById,
  listIdleWorkspaces,
  toAppRelativePath,
  updateWorkspace,
} from "./chat_workspace_store";
import { runWorkspaceScopedOperation } from "./workspace_coordination";
import { publishWorkspaceChanged } from "./workspace_events";

const logger = log.scope("workspace_cleanup");
const IDLE_MS = 60 * 60 * 1000;

// Git collapses fully ignored directories. A generic name such as "build",
// "out", "dist" or ".cache" does not establish that every file is disposable.
// Limit framework artifacts to the app itself, including in a monorepo.
const FRAMEWORK_OUTPUT =
  /^\.(next|nuxt|svelte-kit|astro|turbo|vite|parcel-cache)\/?$/;
const REGENERABLE_FILE = /(^|\/)(next-env\.d\.ts|[^/]+\.tsbuildinfo)$/;

// A stopped checkout kept for its contents is not rescanned every minute,
// only once its activity or integration result changes. Skipping a scan can
// only keep a checkout longer, never remove one.
const keptCheckouts = new Map<number, string>();

function keepKey(workspace: ChatWorkspaceRow): string {
  return [
    workspace.lastActiveAt?.getTime(),
    workspace.integrationStatus,
    workspace.lastIntegratedCommit,
  ].join(":");
}

function eligible(
  workspace: ChatWorkspaceRow | undefined,
  cutoff: Date,
): workspace is ChatWorkspaceRow {
  return (
    workspace?.status === "active" &&
    workspace.lastActiveAt !== null &&
    workspace.lastActiveAt <= cutoff &&
    !isIntegrationPending(workspace.integrationStatus) &&
    !isPreviewVisible(workspaceRuntimeId(workspace.id))
  );
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fsSync.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Mirroring media and plans is best-effort. A failed copy back to the
// app must not cost the only copy of an attachment. Compare in bounded
// memory, never following links, and allow newer files on the app side.
async function isMirrored(
  source: string,
  copy: string,
  allowDirectory: boolean,
  mirrors: Map<string, Stats>,
): Promise<boolean> {
  const [a, b] = await Promise.all(
    [source, copy].map((file) => fs.lstat(file).catch(() => null)),
  );
  if (a) mirrors.set(source, a);
  if (b) mirrors.set(copy, b);
  if (allowDirectory && b?.isDirectory()) {
    const names = await fs.readdir(copy);
    if (!names.length) return true;
    if (!a?.isDirectory()) return false;
    for (const name of names) {
      if (
        !(await isMirrored(
          path.join(source, name),
          path.join(copy, name),
          true,
          mirrors,
        ))
      )
        return false;
    }
    return true;
  }
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size) return false;
  return (await fileDigest(source)) === (await fileDigest(copy));
}

async function checkoutStatus(workspace: ChatWorkspaceRow) {
  const status = await execGit(
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--ignore-submodules=none",
      "--untracked-files=normal",
      "--ignored=matching",
    ],
    workspace.path,
  );
  if (status.exitCode !== 0 || status.stderr.trim()) return null;
  return status.stdout;
}

// A clean Git status alone misses ignored local data, and the ordinary
// user-visible status also hides install-written changes. Only discard
// dependencies, build output, Dyad's mirrors, and exact copies of the app's
// environment. Resolves to why the checkout must stay, or null.
async function keepReason(
  workspace: ChatWorkspaceRow,
  original: string,
): Promise<string | null> {
  const marker = await readMarker(workspace.path);
  if (
    marker?.chatId !== workspace.chatId ||
    marker.appId !== workspace.appId ||
    !isLinkedWorktreeOf(workspace.path, original)
  )
    return "not a checkout Dyad owns";
  const initial = await checkoutStatus(workspace);
  if (initial === null) return "unreadable status";
  const mirrors = new Map<string, Stats>();
  for (const entry of initial.split("\0")) {
    if (!entry) continue;
    if (!entry.startsWith("!! ")) return `changed ${entry.slice(3)}`;
    const file = entry.slice(3);
    const relative = toAppRelativePath(workspace, file);
    if (
      /(^|\/)node_modules\/$/.test(file) ||
      (file.endsWith("/") && FRAMEWORK_OUTPUT.test(relative)) ||
      REGENERABLE_FILE.test(file)
    )
      continue;
    const metadata = file.endsWith("/") && /^\.dyad\/?$/.test(relative);
    if (
      (!metadata && !/^\.env[^/]*$/.test(relative)) ||
      !(await isMirrored(
        path.resolve(original, relative),
        path.resolve(workspace.path, file),
        metadata,
        mirrors,
      ))
    )
      return `ignored local data in ${file}`;
  }
  // External editors don't acquire Dyad's claims. A large attachment can
  // take seconds to hash. Recheck both sides of each mirror and do the
  // Git health, index and final status checks only after that slow work.
  for (const [file, before] of mirrors) {
    const after = await fs.lstat(file).catch(() => null);
    if (
      !after ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeMs !== after.ctimeMs ||
      before.mtimeMs !== after.mtimeMs
    )
      return "mirrored files changed during inspection";
  }
  const health = await inspectRepositoryHealth({ path: workspace.path });
  if (
    health.operationInProgress ||
    health.branch !== workspace.branch ||
    health.headOid !== workspace.lastIntegratedCommit ||
    !health.isClean
  )
    return "uncommitted, unmerged or in-progress Git state";
  // Status cannot see edits to files marked assume-unchanged or
  // skip-worktree, so any such flag keeps the checkout. Each entry reads
  // `<tag> <mode> <object> <stage>\t<path>`.
  const index = await execGit(
    ["--no-optional-locks", "ls-files", "-v", "--stage", "-z"],
    workspace.path,
  );
  if (index.exitCode !== 0) return "unreadable index";
  const entries = index.stdout.split("\0").filter(Boolean);
  if (entries.some((entry) => !entry.startsWith("H ")))
    return "files hidden from git status";
  // Nor does it list ignored files inside a submodule, so an initialized
  // one may hold local data (its own `.env.local`) nothing here can see.
  for (const entry of entries) {
    if (!entry.startsWith("H 160000 ")) continue;
    const submodule = entry.slice(entry.indexOf("\t") + 1);
    const contents = await fs
      .readdir(path.join(workspace.path, submodule))
      .catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? [] : null,
      );
    if (contents === null || contents.length > 0)
      return `initialized submodule ${submodule}`;
  }
  if (
    !isLinkedWorktreeOf(workspace.path, original) ||
    (await checkoutStatus(workspace)) !== initial
  )
    return "checkout changed during inspection";
  return null;
}

async function cleanWorkspace(
  candidate: ChatWorkspaceRow,
  cutoff: Date,
  signal?: AbortSignal,
) {
  const { appId, id } = candidate;
  const runtimeId = workspaceRuntimeId(id);
  if (
    !eligible(candidate, cutoff) ||
    chatWorkspaceRegistry.isWorkspaceInUse(id) ||
    (!runningApps.has(runtimeId) &&
      ((candidate.integrationStatus !== "idle" &&
        candidate.integrationStatus !== "merged") ||
        keptCheckouts.get(id) === keepKey(candidate)))
  )
    return;
  await runWorkspaceScopedOperation(
    {
      appId,
      workspaceKey: runtimeId,
      operation: "clean up idle chat workspace",
      appResources: [
        readAppResource("app-path"),
        readAppResource("repository-ref"),
      ],
      workspaceResources: ["repository", "runtime"],
      signal,
      refuseWhenRecording: "clean up an idle workspace",
    },
    async () => {
      // Claim only after coordinator admission. A queued sweep must not
      // prevent a new turn from starting and refreshing the deadline.
      const workspace = getWorkspaceById(id);
      if (signal?.aborted || !eligible(workspace, cutoff)) return;
      const release = chatWorkspaceRegistry.tryClaimWorkspaceForRemoval(
        appId,
        id,
      );
      if (!release) return;
      try {
        // Stop first, even for dirty, paused, failed or previously kept
        // checkouts. Only disk reclamation depends on recoverability.
        const shutdown = await stopPreviewForReclamation(id);
        if (shutdown.kind === "failed") throw shutdown.error;
        if (shutdown.kind === "possibly-running") return;
        if (
          workspace.integrationStatus !== "idle" &&
          workspace.integrationStatus !== "merged"
        )
          return;
        if (signal?.aborted) return;
        await reclaimCheckout(workspace, shutdown, cutoff, signal);
      } finally {
        release();
      }
    },
  );
}

// The caller retains the runtime and repository claims and the removal
// reservation through the final check and filesystem operation.
async function reclaimCheckout(
  workspace: ChatWorkspaceRow,
  shutdown: ConfirmedWorkspaceShutdown,
  cutoff: Date,
  signal?: AbortSignal,
) {
  const { appId, id } = workspace;
  const original = await getOriginalAppPath(appId);
  if (!original) return;
  const reason = await keepReason(workspace, original);
  if (reason) {
    keptCheckouts.set(id, keepKey(workspace));
    logger.info(`Keeping idle checkout for workspace ${id}: ${reason}`);
    return;
  }
  const current = getWorkspaceById(id);
  if (
    signal?.aborted ||
    !eligible(current, cutoff) ||
    !shutdown.stillStopped() ||
    current.branch !== workspace.branch ||
    current.lastIntegratedCommit !== workspace.lastIntegratedCommit ||
    current.integrationStatus !== workspace.integrationStatus
  )
    return;
  // Persist before removal. Recovery repairs a surviving checkout
  // instead of ever resuming this as destructive manual deletion.
  updateWorkspace(id, { status: "dormant" });
  keptCheckouts.delete(id);
  try {
    await removeLinkedWorktree({
      repositoryPath: original,
      worktreePath: workspace.path,
    });
    shutdown.checkoutRemoved();
    logger.info(`Freed idle checkout for workspace ${id}`);
  } catch (error) {
    await chatWorkspaceService.reconcileDormantCheckout(workspace);
    throw error;
  } finally {
    publishWorkspaceChanged(appId);
  }
}

export async function cleanIdleWorkspaces(signal?: AbortSignal): Promise<void> {
  await chatWorkspaceService.waitForRecovery();
  if (signal?.aborted) return;
  const cutoff = new Date(Date.now() - IDLE_MS);
  for (const workspace of listIdleWorkspaces(cutoff)) {
    if (signal?.aborted) break;
    try {
      await cleanWorkspace(workspace, cutoff, signal);
    } catch (error) {
      if (!signal?.aborted)
        logger.warn(`Could not clean workspace ${workspace.id}`, error);
    }
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;

export function startWorkspaceCleanup(): void {
  if (controller) return;
  controller = new AbortController();
  const { signal } = controller;
  const run = async () => {
    try {
      await cleanIdleWorkspaces(signal);
    } catch (error) {
      logger.warn("Idle workspace cleanup failed", error);
    } finally {
      if (!signal.aborted) timer = setTimeout(run, 60_000);
    }
  };
  void run();
}

export function stopWorkspaceCleanup(): void {
  controller?.abort();
  controller = undefined;
  clearTimeout(timer);
}
