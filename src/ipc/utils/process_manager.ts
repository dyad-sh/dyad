import { ChildProcess, spawn } from "node:child_process";
import treeKill from "tree-kill";
import log from "electron-log";
import type { Worker } from "node:worker_threads";
import type { RuntimeMode2 } from "@/lib/schemas";
import { appOperationCoordinator } from "../services/app_operation_coordinator";
import {
  destroyCloudSandbox,
  stopCloudSandboxFileSync,
  unregisterRunningCloudSandbox,
} from "./cloud_sandbox_provider";
import { readSettings } from "../../main/settings";
import { endRecordingForApp } from "../services/recording_registry";
import type { AppRunInvocationRef, PreviewAuthStatus } from "@/app_run/state";
import type { AppRuntimeOutput } from "@/ipc/types/app_runtime";
import type { WebContents } from "electron";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { chatWorkspaceRegistry } from "../services/chat_workspace_registry";
import {
  isWorkspaceRuntimeId,
  workspaceRuntimeId,
  workspaceIdFromRuntimeId,
} from "../../../shared/workspace_runtime_id";
import {
  readWorkspacePreviewHistory,
  writeWorkspacePreviewHistory,
} from "../services/chat_workspace_store";
import { getAppPort } from "../../../shared/ports";
import { killProcessTreeSync } from "./kill_process_tree_sync";
import { isLoopbackListening, probePort } from "./probe_port";
import type { PreviewAuthTarget } from "../services/preview_auth_target";

const logger = log.scope("process_manager");

// Define a type for the value stored in runningApps
export interface RunningAppInfo {
  /** Preview address choice captured at startup; settings changes need a restart. */
  previewHostname?: string;
  process: ChildProcess | null;
  processId: number;
  /** Correlation identity of the run/restart that owns this producer. */
  invocationRef?: AppRunInvocationRef;
  mode: RuntimeMode2;
  /** Output producer captured when this runtime invocation is created. */
  output?: AppRuntimeOutput;
  containerName?: string;
  cloudSandboxId?: string;
  cloudPreviewUrl?: string;
  cloudPreviewAuthToken?: string;
  proxyAuthToken?: string;
  cloudSyncErrorMessage?: string;
  cloudLogAbortController?: AbortController;
  /** Timestamp of when this app was last viewed/selected in the preview panel */
  lastViewedAt: number;
  /** Proxy URL for the running app, set when the proxy server starts */
  proxyUrl?: string;
  previewAuthTarget?: PreviewAuthTarget | null;
  /** Fences startup lookups against provider switches, including disconnects. */
  previewAuthTargetRevision?: number;
  previewAuth?: PreviewAuthStatus;
  /** Runtime-owned registration; cancelled and drained on stop or replacement. */
  previewAuthRegistration?: {
    target: PreviewAuthTarget;
    origin: string;
    invocationRef?: AppRunInvocationRef;
    output?: AppRuntimeOutput;
    controller: AbortController;
    settled: Promise<void>;
  };
  /** Install repair started by the close handler. Stop must drain it before removing the checkout. */
  installRetry?: Promise<boolean>;
  /** A custom command can print URLs for services it does not own. */
  customPreview?: { ports: Set<number>; settle: () => void };
  proxyStartup?: Promise<void>;
  proxyStartupError?: Error;
  /** Releases a pending readiness wait for a queued, intentional Stop. */
  stopRequested?: boolean;
  proxyAbortController?: AbortController;
  previewAbortSignal?: AbortSignal;
  /**
   * Capability embedded in proxied HTML and returned only to the trusted
   * renderer. Auth bootstrap messages must echo it before the preview will
   * accept credentials from its framing parent.
   */
  authBootstrapToken?: string;
  /** Original localhost URL for the running app */
  originalUrl?: string;
  /** Proxy worker dedicated to this running app */
  proxyWorker?: Worker;
  /**
   * Set while a recording's own lifecycle is replacing this process.
   *
   * The child's `close` listener runs to completion before `stopAppByInfo`
   * resumes past its kill and removes the map entry, so an intentional
   * replacement is indistinguishable from a crash at that point. Isolation
   * setup restarts the very app it is preparing to record; without this marker
   * that restart reports itself as `app-stopped` and cancels the session it
   * belongs to.
   */
  recordingOwnedRestart?: boolean;
}

// Store running app processes
export const runningApps = new Map<number, RunningAppInfo>();
// Global counter for process IDs
let processCounterValue = 0;

// Getter and setter for processCounter to allow modification from outside
export const processCounter = {
  get value(): number {
    return processCounterValue;
  },
  set value(newValue: number) {
    processCounterValue = newValue;
  },
  increment(): number {
    return ++processCounterValue;
  },
};

/**
 * Returns [appId, pid] pairs for apps with a locally spawned process.
 * Read-only accessor used by memory diagnostics; excludes cloud/docker apps,
 * which have no local child process to inspect.
 */
export function getRunningAppProcessPids(): { appId: number; pid: number }[] {
  const pairs: { appId: number; pid: number }[] = [];
  for (const [appId, appInfo] of runningApps.entries()) {
    if (appInfo.mode !== "host") {
      continue;
    }
    const pid = appInfo.process?.pid;
    if (typeof pid === "number") {
      pairs.push({ appId, pid });
    }
  }
  return pairs;
}

/** Module-level because the functions below name their child `process`. */
function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Kills a running process with its child processes
 * @param process The child process to kill
 * @param pid The process ID
 * @returns A promise that resolves when the process is closed or timeout:
 *   true once `close` was observed, false on an error or the timeout.
 */
export function killProcess(process: ChildProcess): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const settle = (closed: boolean) => {
      clearTimeout(timeout);
      process.off("close", onClose);
      process.off("error", onError);
      resolve(closed);
    };
    // Add timeout to prevent hanging
    const timeout = setTimeout(() => {
      logger.warn(
        `Timeout waiting for process (PID: ${process.pid}) to close. Force killing may be needed.`,
      );
      settle(false);
    }, 5000); // 5-second timeout

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      logger.info(
        `Received 'close' event for process (PID: ${process.pid}) with code ${code}, signal ${signal}.`,
      );
      settle(true);
    };

    const onError = (err: Error) => {
      logger.error(
        `Error during stop sequence for process (PID: ${process.pid}): ${err.message}`,
      );
      settle(false);
    };
    process.once("close", onClose);
    process.once("error", onError);

    // Ensure PID exists before attempting to kill
    if (process.pid) {
      // Use tree-kill to terminate the entire process tree
      logger.info(
        `Attempting to tree-kill process tree starting at PID ${process.pid}.`,
      );
      treeKill(process.pid, "SIGTERM", (err: Error | undefined) => {
        if (err) {
          logger.warn(`tree-kill error for PID ${process.pid}: ${err.message}`);
        } else {
          logger.info(
            `tree-kill signal sent successfully to PID ${process.pid}.`,
          );
        }
      });
    } else {
      logger.warn(`Cannot tree-kill process: PID is undefined.`);
    }
  });
}

/**
 * Escalate to SIGKILL for a tree that outlived `killProcess`'s SIGTERM window,
 * and wait (bounded) for it to actually close.
 *
 * `killProcess` resolves on its own 5s timeout with the tree still alive, which
 * is fine for a caller that only needs the port back. It is not fine for one
 * that is about to delete the directory the tree is running in: a survivor
 * keeps serving, and on Windows keeps the directory locked.
 *
 * Resolves to whether the tree is CONFIRMED closed, which is narrower than
 * "the signal was sent". Confirmation comes from the root's `close` event, so
 * a root that had already exited resolves `false` — its descendants may have
 * been reparented beyond anything this pid can reach or observe. A caller that
 * needs certainty in that case must check something a survivor would still be
 * holding, such as the port it was serving on.
 */
export function forceKillProcessTree(
  process: ChildProcess,
  timeoutMs = 5000,
): Promise<boolean> {
  const pid = process.pid;
  if (!pid) {
    return Promise.resolve(false);
  }
  // Deliberately NOT short-circuited on the root having exited. The E2E runtime
  // spawns a shell, and a shell that has exited says nothing about the dev
  // server it started: `npm run dev` forks a child that routinely outlives its
  // parent. Reporting "closed" from the root's exit code alone would skip the
  // SIGKILL for exactly the survivor that still holds the sandbox directory.
  // `tree-kill` walks the tree from this pid, and a pid whose whole tree is
  // already gone makes it a no-op that resolves on the timeout below.
  const rootAlreadyExited =
    process.exitCode !== null || process.signalCode !== null;
  // The exception is Windows, where that walk cannot start from a dead root:
  // `taskkill /T` finds descendants through the live process, so it can only
  // fail with "not found". Or worse, the pid has been reused and it force-kills
  // an unrelated tree. Same verdict as a failed signal, without the risk.
  if (rootAlreadyExited && isWindows()) {
    logger.info(
      `Not signalling exited process tree root (PID: ${pid}): Windows cannot reach its descendants.`,
    );
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      logger.warn(
        `Process tree (PID: ${pid}) survived SIGKILL within ${timeoutMs}ms.`,
      );
      settle(false);
    }, timeoutMs);
    const settle = (closed: boolean) => {
      clearTimeout(timeout);
      process.off("close", onClose);
      process.off("error", onError);
      resolve(closed);
    };
    const onClose = () => settle(true);
    const onError = () => settle(false);
    if (!rootAlreadyExited) {
      // `close` fires after the root's stdio has drained, which is the closest
      // signal Node gives that its descendants sharing those pipes are gone.
      process.once("close", onClose);
      process.once("error", onError);
    }
    logger.info(`Escalating to SIGKILL for process tree at PID ${pid}.`);
    treeKill(pid, "SIGKILL", (err: Error | undefined) => {
      if (err) {
        logger.warn(`tree-kill SIGKILL error for PID ${pid}: ${err.message}`);
        settle(false);
      }
      // An exited root has already emitted its `close`, so there is nothing
      // left here to observe — and a descendant that daemonized or was
      // reparented is no longer reachable from this pid at all, so tree-kill's
      // own success says nothing about it either. Report "not confirmed" rather
      // than waiting out the timeout for an event that cannot arrive; a caller
      // that needs certainty has to check something the survivor would still be
      // holding.
      if (rootAlreadyExited) settle(false);
    });
  });
}

/**
 * True only when Docker confirmed that the container stopped.
 */
export function stopDockerContainer(containerName: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const stop = spawn("docker", ["stop", containerName], {
      stdio: "ignore",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    stop.on("close", (code) => resolve(code === 0));
    stop.on("error", () => resolve(false));
  });
}

/**
 * Removes Docker named volumes used for an app's dependencies.
 * Best-effort: resolves even if volumes don't exist.
 */
export function removeDockerVolumesForApp(appId: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const pnpmVolume = `dyad-pnpm-${appId}`;

    const rm = spawn("docker", ["volume", "rm", "-f", pnpmVolume], {
      stdio: "pipe",
    });
    rm.on("close", () => resolve());
    rm.on("error", () => resolve());
  });
}

function hasExited(child: ChildProcess): boolean {
  return (
    typeof child.exitCode === "number" || typeof child.signalCode === "string"
  );
}

/**
 * Whether a process had already closed before `killProcess` listened: it
 * exited and every pipe it shared reached EOF. A descendant that inherited
 * those pipes keeps them open, so this stays false while it lives.
 */
function hasClosed(child: ChildProcess): boolean {
  return (
    hasExited(child) &&
    [child.stdout, child.stderr].every((stream) => !stream || stream.destroyed)
  );
}

// Only the process manager writes or retires preview history. Removing the
// running entry (even on natural exit) never loses evidence a detached
// descendant may still be serving from this checkout.
const historyWriteFailures = new Set<number>();
// Preview output can contain arbitrary links. Bound both SQLite writes on
// the main thread and the number of sockets a sweep can open per checkout.
const MAX_PREVIEW_PORTS = 16;

function updatePreviewHistory(
  id: number,
  { port, pending = 0 }: { port?: number; pending?: number },
): void {
  const history = readWorkspacePreviewHistory(id);
  if (!history) return;
  const isNewPort = port !== undefined && !history.ports.includes(port);
  if (!isNewPort && !pending) return;
  if (isNewPort && history.ports.length >= MAX_PREVIEW_PORTS) {
    if (!history.incomplete)
      writeWorkspacePreviewHistory(id, { ...history, incomplete: true });
    return;
  }
  writeWorkspacePreviewHistory(id, {
    ...history,
    ports: isNewPort ? [...history.ports, port] : history.ports,
    pending: history.pending + pending,
  });
}

export function recordServedUrl(appId: number, url: string): void {
  const id = workspaceIdFromRuntimeId(appId);
  if (id === null) return;
  const port = loopbackPort(url);
  if (port === null) return;
  try {
    updatePreviewHistory(id, { port });
  } catch (error) {
    historyWriteFailures.add(id);
    logger.warn("Could not save workspace preview port", error);
  }
}

/** Keep an unresolved launch or a producer with open pipes across restarts. */
export function markPreviewPending(appId: number): () => void {
  const id = workspaceIdFromRuntimeId(appId);
  if (id === null) return () => {};
  updatePreviewHistory(id, { pending: 1 });
  let pending = true;
  return () => {
    if (!pending) return;
    pending = false;
    try {
      if (!historyWriteFailures.has(id))
        updatePreviewHistory(id, { pending: -1 });
    } catch (error) {
      historyWriteFailures.add(id);
      logger.warn("Could not settle workspace preview history", error);
    }
  };
}

/** Track stdout and stderr independently, including split URLs and output
 * from an older producer after a restart. Proxy selection stays separate. */
export function workspacePreviewOutput(
  appId: number,
  candidates?: Set<number>,
) {
  let tail = "";
  const seen = new Set<number>();
  return (message: string) => {
    if (!isWorkspaceRuntimeId(appId) || seen.size > MAX_PREVIEW_PORTS) return;
    const text = tail + message;
    tail = text.slice(-48).split(/\r?\n/).at(-1) ?? "";
    // A chunk ending in digits could contain only the first half of a
    // port. The close handler supplies a final delimiter for either pipe.
    for (const [url] of text.matchAll(
      /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{1,5}(?=\D)/gi,
    )) {
      const port = loopbackPort(url);
      if (port === null || seen.has(port)) continue;
      seen.add(port);
      recordServedUrl(appId, url);
      candidates?.add(port);
      if (seen.size > MAX_PREVIEW_PORTS) return;
    }
  };
}

// A printed URL alone is not evidence. Require a listener that disappears
// when we stop this live process tree. If its wrapper already exited, a
// detached server may still be running on an entirely different port.
async function listeningPreviewPorts(info: RunningAppInfo): Promise<number[]> {
  if (!info.customPreview || !info.process || hasExited(info.process))
    return [];
  const ports = [...info.customPreview.ports];
  const listening = await Promise.all(
    ports.map((port) => isLoopbackListening(port).catch(() => false)),
  );
  return ports.filter((_, i) => listening[i]);
}

function workspacePorts(appId: number): number[] {
  const id = workspaceIdFromRuntimeId(appId);
  const ports = new Set([getAppPort(appId)]);
  if (id !== null) {
    for (const port of readWorkspacePreviewHistory(id)?.ports ?? [])
      ports.add(port);
  }
  return [...ports];
}

export interface ConfirmedWorkspaceShutdown {
  kind: "confirmed-stopped";
  stillStopped: () => boolean;
  checkoutRemoved: () => void;
}

type WorkspaceShutdown =
  | ConfirmedWorkspaceShutdown
  | { kind: "possibly-running" }
  | { kind: "failed"; error: unknown };

/** Called with runtime admission or after draining the app for deletion.
 * Don't let a failed stop turn into permission to delete the server's cwd. */
export async function stopWorkspacePreview(workspaceId: number): Promise<void> {
  const runtimeId = workspaceRuntimeId(workspaceId);
  const running = runningApps.get(runtimeId);
  if (running)
    await stopAppByInfo(runtimeId, running, { requireConfirmedExit: true });
  if (runningApps.has(runtimeId)) {
    throw new DyadError(
      "The workspace preview is still running.",
      DyadErrorKind.Conflict,
    );
  }
}

/** Called under the workspace runtime claim. Only a confirmed result can
 * authorize reclamation, and only while the same claim is still held. */
export async function stopPreviewForReclamation(
  workspaceId: number,
): Promise<WorkspaceShutdown> {
  const runtimeId = workspaceRuntimeId(workspaceId);
  try {
    await stopWorkspacePreview(workspaceId);

    // Read after the wrapper and its output streams have closed. An earlier
    // Stop, GC or application restart can leave only the persisted history.
    const history = readWorkspacePreviewHistory(workspaceId);
    if (
      !history ||
      history.incomplete ||
      history.pending !== 0 ||
      historyWriteFailures.has(workspaceId)
    ) {
      return { kind: "possibly-running" };
    }
    const ports = new Set([getAppPort(runtimeId), ...history.ports]);
    const probes = await Promise.all(
      [...ports].map((port) => probePort(port, { failClosed: true })),
    );
    if (probes.includes(null)) return { kind: "possibly-running" };
    // A superseded process may still produce output while probing or
    // scanning Git. Never approve a checkout with a newly announced port.
    const stillStopped = () => {
      const latest = readWorkspacePreviewHistory(workspaceId);
      return (
        !runningApps.has(runtimeId) &&
        !historyWriteFailures.has(workspaceId) &&
        latest?.pending === 0 &&
        !latest.incomplete &&
        latest.ports.every((port) => ports.has(port))
      );
    };
    if (!stillStopped()) return { kind: "possibly-running" };
    return {
      kind: "confirmed-stopped",
      stillStopped,
      checkoutRemoved() {
        if (stillStopped())
          writeWorkspacePreviewHistory(workspaceId, { ports: [], pending: 0 });
      },
    };
  } catch (error) {
    return { kind: "failed", error };
  }
}

/**
 * A workspace runtime's stop must not orphan its processes: idle cleanup may
 * delete the checkout they run in. Confirms a stop `killProcess` could not,
 * or throws and leaves the runtime registered.
 */
async function confirmWorkspaceRuntimeStopped(
  appId: number,
  child: ChildProcess,
  requireConfirmedExit: boolean,
): Promise<void> {
  // Escalate only while the wrapper lives. Once it exited, its pid may
  // belong to an unrelated process, and its descendants were reparented
  // beyond anything a signal to that pid reaches.
  if (!hasExited(child) && (await forceKillProcessTree(child))) return;
  if (hasExited(child) && !requireConfirmedExit) {
    // The wrapper exited while something it started still holds its pipes.
    // A background stop keeps the runtime (and so its checkout) instead. A
    // stop the user asked for accepts it once no port the runtime served on
    // answers, so a Restart is never refused until Dyad restarts.
    const ports = workspacePorts(appId);
    const answering = (
      await Promise.all(
        ports.map(async (port) =>
          (await probePort(port)) === null ? port : null,
        ),
      )
    ).find((port) => port !== null);
    if (answering === undefined) {
      // The user can restart, but automatic removal must wait for the
      // output pipes to close even if the probe timed out.
      if (!hasClosed(child)) child.once("close", markPreviewPending(appId));
      logger.warn(
        `Workspace preview ${appId} exited with its output still open, but no port it served on answers; treating it as stopped.`,
      );
      return;
    }
    throw new DyadError(
      `Could not stop the preview: a process it started still serves on port ${answering}. Stop that process, then try again.`,
      DyadErrorKind.Conflict,
    );
  }
  throw new DyadError(
    "Could not stop the preview: a process it started is still running.",
    DyadErrorKind.Conflict,
  );
}

function loopbackPort(url: string): number | null {
  try {
    const { hostname, port, protocol } = new URL(url);
    if (
      !["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"].includes(hostname)
    )
      return null;
    // URL normalizes explicit :80 and :443 away.
    if (protocol !== "http:" && protocol !== "https:") return null;
    return port ? Number(port) || null : protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

/**
 * Stops an app based on its RunningAppInfo (container vs host) and removes it from the running map.
 *
 * Pass `recordingOwnedRestart` when the stop is part of a recording's own
 * lifecycle (isolation setup and teardown restart the app they are recording).
 * The process's `close` listener sees the map entry as still current, so
 * otherwise the restart would be read as the app going away and end the session
 * it is preparing.
 *
 * Pass `requireConfirmedExit` from a stop nobody asked for (preview GC, idle
 * workspace cleanup): a workspace runtime whose processes cannot be confirmed
 * gone then stays registered, rather than being let go once its ports are
 * free.
 */
export async function stopAppByInfo(
  appId: number,
  appInfo: RunningAppInfo,
  options: {
    recordingOwnedRestart?: boolean;
    requireConfirmedExit?: boolean;
  } = {},
): Promise<void> {
  if (appInfo.originalUrl) recordServedUrl(appId, appInfo.originalUrl);
  appInfo.proxyAbortController?.abort();
  appInfo.previewAuthRegistration?.controller.abort();
  if (options.recordingOwnedRestart) {
    appInfo.recordingOwnedRestart = true;
  }
  try {
    if (appInfo.installRetry) {
      // The close handler owns retry errors and deregistration. The abort
      // above also prevents an in-flight repair from spawning a new server.
      await appInfo.installRetry.catch(() => {});
      if (runningApps.get(appId) !== appInfo) return;
    }
    if (appInfo.previewAuthRegistration)
      await appInfo.previewAuthRegistration.settled;
    stopCloudSandboxFileSync(appId);

    if (appInfo.mode === "cloud") {
      if (appInfo.cloudSandboxId) {
        await destroyCloudSandbox(appInfo.cloudSandboxId);
      }
    } else if (appInfo.mode === "docker") {
      const containerName = appInfo.containerName || `dyad-app-${appId}`;
      if (
        !(await stopDockerContainer(containerName)) &&
        isWorkspaceRuntimeId(appId)
      ) {
        throw new DyadError(
          "Docker could not confirm that the workspace preview stopped.",
          DyadErrorKind.External,
        );
      }
    } else if (isWorkspaceRuntimeId(appId) && !appInfo.process?.pid) {
      throw new DyadError(
        "Cannot confirm that the workspace preview stopped because its process is unknown.",
        DyadErrorKind.Conflict,
      );
    } else if (appInfo.process) {
      const child = appInfo.process;
      const listening = appInfo.customPreview
        ? await listeningPreviewPorts(appInfo)
        : [];
      const alreadyExited = hasExited(child);
      // Never signal a wrapper that already exited: its pid may have been
      // reused, and nothing it started is reachable through it any more.
      const closed = alreadyExited
        ? hasClosed(child)
        : (await killProcess(child)) || hasClosed(child);
      if (isWorkspaceRuntimeId(appId) && !closed) {
        await confirmWorkspaceRuntimeStopped(
          appId,
          child,
          options.requireConfirmedExit ?? false,
        );
      }
      if (!alreadyExited && listening.length && (closed || hasClosed(child))) {
        const freed = await Promise.all(
          listening.map((port) =>
            probePort(port, { failClosed: true }).catch(() => null),
          ),
        );
        if (!freed.includes(null)) appInfo.customPreview?.settle();
      }
    }

    if (appInfo.proxyWorker) {
      await appInfo.proxyWorker.terminate();
      appInfo.proxyWorker = undefined;
    }

    appInfo.cloudLogAbortController?.abort();
    appInfo.cloudLogAbortController = undefined;
    unregisterRunningCloudSandbox({ appId });
    if (runningApps.get(appId) === appInfo) runningApps.delete(appId);
  } catch (error) {
    // A failed cloud teardown retains the running app. Drain the cancelled
    // startup before allowing later URL output/restart to rebuild its proxy.
    await appInfo.proxyStartup;
    if (runningApps.get(appId) === appInfo) {
      appInfo.proxyAbortController = new AbortController();
      appInfo.previewAuthRegistration = undefined;
      appInfo.proxyStartupError = undefined;
    }
    throw error;
  } finally {
    // The marker only has to outlive the kill, whose `close` listener runs
    // inside the await above. Left latched on a stop that threw, it would sit
    // on an entry still in `runningApps` and suppress a later, legitimate
    // `app-stopped` — holding the session's claim until the 30-minute cap with
    // no preview left to record.
    appInfo.recordingOwnedRestart = false;
  }
}

/**
 * Removes an app from the running apps map if it's the current process
 * @param appId The app ID
 * @param process The process to check against
 */
export function removeAppIfCurrentProcess(
  appId: number,
  process: ChildProcess,
): void {
  const currentAppInfo = runningApps.get(appId);
  if (currentAppInfo && currentAppInfo.process === process) {
    if (currentAppInfo.originalUrl)
      recordServedUrl(appId, currentAppInfo.originalUrl);
    currentAppInfo.proxyAbortController?.abort();
    currentAppInfo.previewAuthRegistration?.controller.abort();
    if (currentAppInfo.proxyWorker) {
      void currentAppInfo.proxyWorker.terminate();
      currentAppInfo.proxyWorker = undefined;
    }
    currentAppInfo.cloudLogAbortController?.abort();
    currentAppInfo.cloudLogAbortController = undefined;
    stopCloudSandboxFileSync(appId);
    unregisterRunningCloudSandbox({ appId });
    runningApps.delete(appId);
    logger.info(
      `Removed app ${appId} (processId ${currentAppInfo.processId}) from running map. Current size: ${runningApps.size}`,
    );
    // The dev server went away on its own — a crash, or the user killing it
    // outside Dyad. Stop/Restart/Delete end a recording explicitly, but this
    // path had nothing watching it, so isolation and the session's whole-app
    // claim would have been held until the 30-minute cap with no preview left
    // to record.
    //
    // A recording's own restart is the one deliberate stop that does reach
    // here: `stopAppByInfo` only deletes the map entry after the kill resolves,
    // and this listener runs first, so isolation setup would otherwise cancel
    // the session it is preparing. That caller marks its entry instead.
    //
    // `skipRestart` because there is no process to put back — teardown must
    // restore `.env.local`, not resurrect an app the user didn't ask to start.
    // Fire-and-forget: this is a lifecycle callback, and teardown reports its
    // own failures to the recorder bar.
    if (!currentAppInfo.recordingOwnedRestart) {
      void endRecordingForApp(appId, "app-stopped", {
        skipRestart: true,
      }).catch((error) => {
        logger.error(
          `Failed to end app ${appId}'s recording after its process exited: ${error}`,
        );
      });
    }
  } else {
    logger.info(
      `App ${appId} process was already removed or replaced in running map. Ignoring.`,
    );
  }
}

/**
 * Updates the lastViewedAt timestamp for an app.
 * This is called when a user views/selects an app in the preview panel.
 * @param appId The app ID to update
 */
export function updateAppLastViewed(appId: number): void {
  const appInfo = runningApps.get(appId);
  if (appInfo) {
    appInfo.lastViewedAt = Date.now();
    logger.info(`Updated lastViewedAt for app ${appId}`);
  }
}

// Garbage collection interval in milliseconds (check every 1 minute)
const GC_CHECK_INTERVAL_MS = 60 * 1000;
// Time in milliseconds after which an idle app is eligible for garbage collection (10 minutes)
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;

// Preview selection belongs to a window. Switching a second window must
// never unprotect the first one's runtime. Key zero is the headless host.
// A selected preview is protected from the ten-minute GC on every tab, as
// before. Only a visible one (Preview tab, open panel, shown window) also
// defers the idle-hour workspace cleanup.
const selectedPreviews = new Map<number, { appId: number; visible: boolean }>();
const observedWindows = new WeakSet<WebContents>();

export function setCurrentlySelectedAppId(
  appId: number | null,
  sender?: WebContents,
  { visible = true }: { visible?: boolean } = {},
): void {
  const id = sender?.id ?? 0;
  if (sender && !observedWindows.has(sender)) {
    observedWindows.add(sender);
    sender.once("destroyed", () => clearPreviewSelection(id));
    sender.on("render-process-gone", () => clearPreviewSelection(id));
    sender.on("did-navigate", () => clearPreviewSelection(id));
  }
  clearPreviewSelection(id);
  if (appId !== null) {
    selectedPreviews.set(id, { appId, visible });
    updateAppLastViewed(appId);
  }
}

function clearPreviewSelection(id: number): void {
  const previous = selectedPreviews.get(id);
  selectedPreviews.delete(id);
  if (previous !== undefined) updateAppLastViewed(previous.appId);
}

export function isPreviewSelected(appId: number): boolean {
  return [...selectedPreviews.values()].some(
    (selection) => selection.appId === appId,
  );
}

export function isPreviewVisible(appId: number): boolean {
  return [...selectedPreviews.values()].some(
    (selection) => selection.appId === appId && selection.visible,
  );
}

function isPreviewInUse(appId: number): boolean {
  const workspaceId = workspaceIdFromRuntimeId(appId);
  return (
    isPreviewSelected(appId) ||
    (workspaceId !== null &&
      chatWorkspaceRegistry.isWorkspaceInUse(workspaceId))
  );
}

/**
 * Garbage collects idle apps that haven't been viewed in the last 10 minutes
 * and are not the currently selected app.
 */
export async function garbageCollectIdleApps(): Promise<void> {
  if (readSettings().previewIdleTimeoutPolicy === "never") {
    return;
  }

  const now = Date.now();
  const appsToStop: number[] = [];

  for (const [appId, appInfo] of runningApps.entries()) {
    // Never garbage collect the currently selected app
    if (isPreviewInUse(appId)) {
      continue;
    }

    // Check if the app has been idle for more than 10 minutes
    const idleTime = now - appInfo.lastViewedAt;
    if (idleTime >= IDLE_TIMEOUT_MS) {
      logger.info(
        `App ${appId} has been idle for ${Math.round(idleTime / 1000 / 60)} minutes. Marking for garbage collection.`,
      );
      appsToStop.push(appId);
    }
  }

  // Stop idle apps (acquire per-app lock to avoid racing with runApp/stopApp/restartApp)
  for (const appId of appsToStop) {
    try {
      await appOperationCoordinator.run(
        {
          appId,
          operation: "garbage-collect-app-runtime",
          resources: ["runtime"],
        },
        async () => {
          // Re-check: the user may have selected this app while we were stopping others
          if (isPreviewInUse(appId)) {
            logger.info(
              `Skipping GC for app ${appId}: it became active during this GC cycle`,
            );
            return;
          }
          const appInfo = runningApps.get(appId);
          if (!appInfo) return;
          // Re-check idle time under lock in case the app was viewed/restarted
          const recheckIdle = Date.now() - appInfo.lastViewedAt;
          if (recheckIdle < IDLE_TIMEOUT_MS) {
            logger.info(
              `Skipping GC for app ${appId}: idle time refreshed during lock wait`,
            );
            return;
          }
          logger.info(`Garbage collecting idle app ${appId}`);
          // Idle workspace cleanup may later delete a checkout. A runtime
          // this cannot confirm stopped stays registered for it to see.
          await stopAppByInfo(appId, appInfo, { requireConfirmedExit: true });
        },
      );
    } catch (error) {
      logger.error(`Failed to garbage collect app ${appId}:`, error);
    }
  }

  if (appsToStop.length > 0) {
    logger.info(
      `Garbage collection complete. Stopped ${appsToStop.length} idle app(s). Running apps: ${runningApps.size}`,
    );
  }
}

// Start the garbage collection timer
let gcTimeoutId: ReturnType<typeof setTimeout> | null = null;

/**
 * Starts the garbage collection timer to periodically clean up idle apps.
 * Uses recursive setTimeout instead of setInterval to prevent overlapping
 * executions when garbageCollectIdleApps takes longer than the interval.
 */
export function startAppGarbageCollection(): void {
  if (gcTimeoutId !== null) {
    logger.info("App garbage collection already running");
    return;
  }

  logger.info(
    `Starting app garbage collection (interval: ${GC_CHECK_INTERVAL_MS / 1000}s, idle timeout: ${IDLE_TIMEOUT_MS / 1000 / 60} minutes)`,
  );

  const runGarbageCollection = () => {
    garbageCollectIdleApps()
      .catch((error) => {
        logger.error("Error during app garbage collection:", error);
      })
      .finally(() => {
        // Only schedule next run if not stopped
        if (gcTimeoutId !== null) {
          gcTimeoutId = setTimeout(runGarbageCollection, GC_CHECK_INTERVAL_MS);
        }
      });
  };

  gcTimeoutId = setTimeout(runGarbageCollection, GC_CHECK_INTERVAL_MS);
}

/**
 * Stops the garbage collection timer.
 */
export function stopAppGarbageCollection(): void {
  if (gcTimeoutId !== null) {
    clearTimeout(gcTimeoutId);
    gcTimeoutId = null;
    logger.info("Stopped app garbage collection");
  }
}

/**
 * Synchronously sends kill signals to all running apps without awaiting completion.
 * Used during app quit when Electron's EventEmitter does not await async handlers.
 */
export function stopAllAppsSync(): void {
  const appIds = Array.from(runningApps.keys());
  logger.info(`Synchronously stopping ${appIds.length} running app(s) on quit`);

  for (const appId of appIds) {
    const appInfo = runningApps.get(appId);
    if (!appInfo) continue;

    appInfo.proxyAbortController?.abort();
    appInfo.previewAuthRegistration?.controller.abort();
    if (appInfo.proxyWorker) {
      void appInfo.proxyWorker.terminate();
      appInfo.proxyWorker = undefined;
    }

    if (appInfo.mode === "cloud") {
      appInfo.cloudLogAbortController?.abort();
      appInfo.cloudLogAbortController = undefined;
      stopCloudSandboxFileSync(appId);
      unregisterRunningCloudSandbox({ appId });
      if (appInfo.cloudSandboxId) {
        void destroyCloudSandbox(appInfo.cloudSandboxId).catch((error) => {
          logger.warn(
            `Failed to destroy cloud sandbox ${appInfo.cloudSandboxId} for app ${appId} during quit: ${error}`,
          );
        });
      }
      logger.info(
        `Cloud sandbox ${appInfo.cloudSandboxId ?? "<unknown>"} for app ${appId} will be reconciled asynchronously after quit if needed.`,
      );
    } else if (appInfo.mode === "docker") {
      const containerName = appInfo.containerName || `dyad-app-${appId}`;
      // Fire-and-forget: spawn docker stop without awaiting
      const stop = spawn("docker", ["stop", containerName], {
        stdio: "ignore",
      });
      stop.on("error", (err) => {
        logger.warn(
          `Failed to stop docker container for app ${appId} (${containerName}): ${err.message}`,
        );
      });
      logger.info(`Sent docker stop for app ${appId} (${containerName})`);
    } else if (appInfo.process?.pid) {
      if (hasExited(appInfo.process)) continue;
      const pid = appInfo.process.pid;
      if (killProcessTreeSync(pid)) {
        logger.info(`Sent SIGTERM to app ${appId} (PID ${pid})`);
      } else {
        logger.warn(
          `Failed to synchronously terminate app ${appId} (PID ${pid}) during quit`,
        );
        continue;
      }
    }
    runningApps.delete(appId);
  }
}
