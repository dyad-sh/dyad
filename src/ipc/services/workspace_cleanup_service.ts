import fs from "node:fs/promises";
import path from "node:path";
import log from "electron-log";
import { getAppPort } from "../../../shared/ports";
import { workspaceRuntimeId } from "../../../shared/workspace_runtime_id";
import { isIntegrationPending } from "@/workspace_integration/state";
import { execGit, inspectRepositoryHealth } from "@/ipc/utils/git_utils";
import {
  isLinkedWorktreeOf,
  removeLinkedWorktree,
} from "@/ipc/utils/git_worktree_utils";
import {
  forgetServedPorts,
  getServedPorts,
  isPreviewVisible,
  runningApps,
  stopAppByInfo,
} from "@/ipc/utils/process_manager";
import { probePort } from "@/ipc/utils/probe_port";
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

// Ignored output that installs, dev servers and builds regenerate. Git
// reports a fully ignored directory once, with a trailing slash, so these
// match at any depth without descending into it.
const REGENERABLE_DIRECTORY =
  /(^|\/)(node_modules|\.next|\.nuxt|\.output|\.svelte-kit|\.astro|\.turbo|\.vite|\.cache|\.parcel-cache|dist|build|out)\/$/;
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

async function sameFile(source: string, copy: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [source, copy].map((file) => fs.lstat(file).catch(() => null)),
  );
  return (
    !!a?.isFile() &&
    !!b?.isFile() &&
    (await fs.readFile(source)).equals(await fs.readFile(copy))
  );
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
  if (status.exitCode !== 0 || status.stderr.trim()) return "unreadable status";
  for (const entry of status.stdout.split("\0")) {
    if (!entry) continue;
    if (!entry.startsWith("!! ")) return `changed ${entry.slice(3)}`;
    const file = entry.slice(3);
    const relative = toAppRelativePath(workspace, file);
    if (
      (file.endsWith("/") && (relative === ".dyad/" || relative === ".dyad")) ||
      REGENERABLE_DIRECTORY.test(file) ||
      REGENERABLE_FILE.test(file)
    )
      continue;
    if (
      !/^\.env[^/]*$/.test(relative) ||
      !(await sameFile(
        path.join(original, relative),
        path.join(workspace.path, file),
      ))
    )
      return `ignored local data in ${file}`;
  }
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
      appResources: [readAppResource("app-path"), "repository-ref"],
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
        // Read before stopping, which drops the running entry's URL.
        const ports = [getAppPort(runtimeId), ...getServedPorts(runtimeId)];
        const running = runningApps.get(runtimeId);
        if (running)
          await stopAppByInfo(runtimeId, running, {
            requireConfirmedExit: true,
          });
        // Paused, failed and dirty workspaces still benefit from stopping
        // the preview. Keep their files and all pending integration state.
        if (
          workspace.integrationStatus !== "idle" &&
          workspace.integrationStatus !== "merged"
        )
          return;
        // A detached descendant may outlive the wrapper, including after
        // an earlier ten-minute preview GC or a restart of Dyad. A custom
        // start command may serve away from the deterministic port.
        for (const port of new Set(ports)) {
          if ((await probePort(port, { failClosed: true })) === null) {
            logger.debug(
              `Keeping idle checkout for workspace ${id}: port ${port} is in use`,
            );
            return;
          }
        }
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
          // Every port it served on was just probed free. A restored
          // checkout's preview records its own.
          forgetServedPorts(runtimeId);
          logger.info(`Freed idle checkout for workspace ${id}`);
        } catch (error) {
          await chatWorkspaceService.reconcileDormantCheckout(workspace);
          throw error;
        } finally {
          publishWorkspaceChanged(appId);
        }
      } finally {
        release();
      }
    },
  );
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
