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
  isPreviewSelected,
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

function eligible(
  workspace: ChatWorkspaceRow | undefined,
  cutoff: Date,
): workspace is ChatWorkspaceRow {
  return (
    workspace?.status === "active" &&
    workspace.lastActiveAt !== null &&
    workspace.lastActiveAt <= cutoff &&
    !isIntegrationPending(workspace.integrationStatus) &&
    !isPreviewSelected(workspaceRuntimeId(workspace.id))
  );
}

// A clean Git status alone misses ignored local data, and the ordinary
// user-visible status also hides install-written changes. Only discard
// dependencies, Dyad's mirrors, and exact copies of the app's environment.
async function canRecreate(
  workspace: ChatWorkspaceRow,
  original: string,
): Promise<boolean> {
  const marker = await readMarker(workspace.path);
  if (
    marker?.chatId !== workspace.chatId ||
    marker.appId !== workspace.appId ||
    !isLinkedWorktreeOf(workspace.path, original)
  )
    return false;
  const health = await inspectRepositoryHealth({ path: workspace.path });
  if (
    health.operationInProgress ||
    health.branch !== workspace.branch ||
    health.headOid !== workspace.lastIntegratedCommit ||
    !health.isClean
  )
    return false;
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
  if (status.exitCode !== 0 || status.stderr.trim()) return false;
  for (const entry of status.stdout.split("\0")) {
    if (!entry) continue;
    if (!entry.startsWith("!! ")) return false;
    const file = entry.slice(3);
    const relative = toAppRelativePath(workspace, file);
    if (
      (file.endsWith("/") && (relative === ".dyad/" || relative === ".dyad")) ||
      /(^|\/)node_modules\/$/.test(file)
    )
      continue;
    if (!/^\.env[^/]*$/.test(relative)) return false;
    const source = path.join(original, relative);
    const copy = path.join(workspace.path, file);
    if (
      !(await fs.lstat(source)).isFile() ||
      !(await fs.lstat(copy)).isFile() ||
      !(await fs.readFile(source)).equals(await fs.readFile(copy))
    )
      return false;
  }
  return true;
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
      candidate.integrationStatus !== "idle" &&
      candidate.integrationStatus !== "merged")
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
        const running = runningApps.get(runtimeId);
        if (running) await stopAppByInfo(runtimeId, running);
        // Paused, failed and dirty workspaces still benefit from stopping
        // the preview. Keep their files and all pending integration state.
        if (
          workspace.integrationStatus !== "idle" &&
          workspace.integrationStatus !== "merged"
        )
          return;
        // A detached descendant may outlive the wrapper, including after
        // an earlier ten-minute preview GC or a restart of Dyad.
        if ((await probePort(getAppPort(runtimeId))) === null) return;
        const original = await getOriginalAppPath(appId);
        if (!original || !(await canRecreate(workspace, original))) return;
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
        try {
          await removeLinkedWorktree({
            repositoryPath: original,
            worktreePath: workspace.path,
          });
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
