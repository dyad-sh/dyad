import { readAppResource } from "@/ipc/services/app_operation_coordinator";
import {
  runWorkspaceScopedOperation,
  type WorkspaceScopedOperationRequest,
} from "@/ipc/services/workspace_coordination";
import type { AgentContext } from "@/pro/main/ipc/handlers/local_agent/tools/types";

/** Takes the claims and resolves with the function that releases them. */
export type AcquireShellClaims = (
  request: WorkspaceScopedOperationRequest,
) => Promise<() => void>;

const acquireWithCoordinator: AcquireShellClaims = (request) =>
  new Promise((resolve, reject) => {
    runWorkspaceScopedOperation(
      request,
      () =>
        new Promise<void>((release) => {
          resolve(() => release());
        }),
    ).catch(reject);
  });

/**
 * The claims Dyad's `run_shell` holds while a command runs, held for each
 * native Bash command, so a command never overlaps work that must not see
 * the app change under it: another chat's merge into the app, a version
 * restore, a configuration swap.
 *
 * Claims are taken once Dyad's hook lets the command run, are dropped while
 * a person is asked to approve it, and are released as soon as the command
 * finishes (PostToolUse), the CLI reports its result (including a denial
 * after the hook), or the turn ends. Dyad's file tools take no claims, so
 * neither do Claude Code's.
 */
export function createNativeShellLocks(
  ctx: Pick<AgentContext, "appId" | "workspaceCoordinationKey">,
  acquire: AcquireShellClaims = acquireWithCoordinator,
) {
  const held = new Map<string, () => void>();
  /** Calls whose result already arrived, so claims taken late are dropped. */
  const finished = new Set<string>();
  const request = (signal: AbortSignal): WorkspaceScopedOperationRequest => ({
    appId: ctx.appId,
    workspaceKey: ctx.workspaceCoordinationKey,
    operation: "run-claude-code-shell",
    appResources: [
      readAppResource("app-path"),
      readAppResource("repository-ref"),
      "provider",
      "runtime-config",
    ],
    workspaceResources: ["repository", readAppResource("runtime")],
    signal,
    refuseWhenRecording: "run shell commands",
  });
  const drop = (toolUseId: string) => {
    held.get(toolUseId)?.();
    held.delete(toolUseId);
  };
  return {
    /** Wait for the claims for one command. Throws when they cannot be taken
     * (the turn stopped, or a recording holds the app). */
    async hold(toolUseId: string, signal: AbortSignal): Promise<void> {
      if (held.has(toolUseId)) return;
      finished.delete(toolUseId);
      const releaseClaims = await acquire(request(signal));
      // The call can end (a hook timeout, the turn stopping) while the
      // claims were awaited.
      if (signal.aborted || finished.has(toolUseId)) {
        releaseClaims();
        signal.throwIfAborted();
        return;
      }
      held.set(toolUseId, releaseClaims);
    },
    /** Let other work in while a person decides; `hold` takes them again. */
    pause: drop,
    /** The call finished, or the CLI reported its result. */
    release(toolUseId: string) {
      finished.add(toolUseId);
      drop(toolUseId);
    },
    isHeld: (toolUseId: string) => held.has(toolUseId),
    releaseAll() {
      // Deleting the current entry is safe while iterating a Map.
      for (const id of held.keys()) drop(id);
    },
  };
}

export type NativeShellLocks = ReturnType<typeof createNativeShellLocks>;
