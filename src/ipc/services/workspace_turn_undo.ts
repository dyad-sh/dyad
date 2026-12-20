import { and, desc, eq, gt, gte, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { chats, messages } from "@/db/schema";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { parseDyadCommitTrailers } from "@/shared/dyad_commit_trailers";
import { blockNewStreamsForChat } from "@/ipc/handlers/chat_stream_handlers";
import { assertCanUndoChatTurn } from "@/ipc/utils/workspace_repair_history";
import {
  execGit,
  getCurrentCommitHash,
  gitCommit,
  inspectRepositoryHealth,
} from "@/ipc/utils/git_utils";
import {
  listCommitsNotIn,
  revertCommitsAsOne,
  stageAllChanges,
} from "@/ipc/utils/git_worktree_utils";
import {
  getStoredTurnOutcomeForMessage,
  type StoredTurnOutcome,
} from "@/ipc/utils/turn_outcome";
import { workspaceRuntimeId } from "../../../shared/workspace_runtime_id";
import { readAppResource } from "./app_operation_coordinator";
import { readCommitOrigin } from "./isolated_restore_target";
import { publishChatInvalidations } from "./chat_actor_platform";
import { chatWorkspaceRegistry } from "./chat_workspace_registry";
import { chatWorkspaceService } from "./chat_workspace_service";
import {
  getActiveWorkspaceForChat,
  getWorkspaceAppPath,
  getWorkspaceForChat,
  isWorkspaceIntegrated,
  recordWorkspaceActivity,
  type ChatWorkspaceRow,
} from "./chat_workspace_store";
import { publishWorkspaceChanged } from "./workspace_events";
import {
  commitInstallChanges,
  workspaceIntegrationQueue,
} from "./workspace_integration_queue";
import { runWorkspaceScopedOperation } from "./workspace_coordination";

function turnKey(chatId: number, turnId: number): string {
  return `${chatId}:${turnId}`;
}

/**
 * Why a merged response can no longer be undone: Undo reverts only the
 * target's latest change. After an Undo merges, that change is the Undo itself
 * (its squash names this chat), so say so rather than suggest another chat.
 */
async function describeNewerChanges(
  workspace: ChatWorkspaceRow,
  targetTip: string,
): Promise<string> {
  const branch = workspace.targetBranch;
  const hint =
    'To roll this response back anyway, use "Restore to this point" on its prompt.';
  const tipOrigin = await readCommitOrigin(workspace.path, targetTip);
  if (tipOrigin?.chatId === workspace.chatId && tipOrigin.workspaceBranch) {
    return `A newer change from this chat (such as its last Undo) has landed on ${branch} since this response was merged, and Undo only reverts the latest change there. ${hint}`;
  }
  return `Newer changes have landed on ${branch} since this response was merged, and Undo only reverts the latest change there. ${hint}`;
}

/** Checks every turn the action would revert against the same target tip. */
export async function getWorkspaceTurnsToUndo(
  workspace: ChatWorkspaceRow,
  fromUserMessageId: number,
) {
  const turns = await db.query.messages.findMany({
    columns: { id: true, sourceCommitHash: true, commitHash: true },
    where: and(
      eq(messages.chatId, workspace.chatId),
      eq(messages.role, "assistant"),
      gt(messages.id, fromUserMessageId),
      isNotNull(messages.commitHash),
    ),
    orderBy: desc(messages.id),
  });
  if (turns.length === 0) return { turns, blockedReason: null };

  const targetTip = await getCurrentCommitHash({
    path: workspace.path,
    ref: `refs/heads/${workspace.targetBranch}`,
  });
  // The turn each response was written in, which is what its landing squash
  // names: a fork's copied responses have new ids, but their checkpoint
  // (copied as `commitHash`) still names the original chat and turn. One
  // with no trailers was written here, or in the app's folder.
  const checkpoints = new Map<string, string>();
  const chatIds = new Set<number>();
  for (const turn of turns) {
    const origin = await readCommitOrigin(workspace.path, turn.commitHash!);
    const chatId = origin?.chatId ?? workspace.chatId;
    const turnId =
      origin?.turnMessageIds[0] ??
      (chatId === workspace.chatId ? turn.id : null);
    if (turnId === null) continue;
    checkpoints.set(turnKey(chatId, turnId), turn.commitHash!);
    chatIds.add(chatId);
  }
  if (checkpoints.size === 0) return { turns, blockedReason: null };
  // A squash that includes a turn can only land after its starting commit.
  // Older messages may lack that checkpoint, in which case search all history.
  const beforeTurns = turns.at(-1)?.sourceCommitHash;
  const log = await execGit(
    [
      "log",
      "-z",
      "--format=%H%x00%B",
      "--fixed-strings",
      // Any of them: `--grep` options are alternatives.
      ...[...chatIds].map((chatId) => `--grep=Dyad-Chat: ${chatId}`),
      targetTip,
      ...(beforeTurns ? [`^${beforeTurns}`] : []),
      "--",
    ],
    workspace.path,
  );
  if (log.exitCode !== 0) {
    throw new DyadError(
      `Could not check the merge history of ${workspace.targetBranch}: ${log.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }

  const entries = log.stdout.split("\0");
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const oid = entries[i];
    const origin = parseDyadCommitTrailers(entries[i + 1]);
    if (origin.chatId === null || !origin.workspaceBranch) continue;
    for (const id of origin.turnMessageIds) {
      const key = turnKey(origin.chatId, id);
      const checkpoint = checkpoints.get(key);
      if (!checkpoint || checkpoint === oid) continue;
      if (oid !== targetTip) {
        return {
          turns,
          blockedReason: await describeNewerChanges(workspace, targetTip),
        };
      }
      // The tip itself includes this turn, even if an older copy of the
      // squash is also reachable (for example after a cherry-pick).
      checkpoints.delete(key);
    }
  }
  return { turns, blockedReason: null };
}

/** How the chat's latest turn (from `fromUserMessageId` on) ended. */
async function getLatestTurnOutcome(
  chatId: number,
  fromUserMessageId: number,
): Promise<StoredTurnOutcome> {
  const latestUserMessage = await db.query.messages.findFirst({
    columns: { id: true },
    where: and(
      eq(messages.chatId, chatId),
      eq(messages.role, "user"),
      gte(messages.id, fromUserMessageId),
    ),
    orderBy: desc(messages.id),
  });
  if (!latestUserMessage) return "unknown";
  return getStoredTurnOutcomeForMessage({
    chatId,
    messageId: latestUserMessage.id,
  });
}

/**
 * Why Undo/Retry can't run for a chat whose worktree is unavailable, or null
 * when it has no unavailable worktree. The chat shows such a worktree as its
 * workspace, so this says how to recover rather than that it has none.
 */
export function getUnavailableWorkspaceUndoReason(
  chatId: number,
): string | null {
  const workspace = getWorkspaceForChat(chatId);
  if (workspace?.status !== "unavailable") return null;
  return (
    workspace.integrationDetail ??
    "This chat's worktree is unavailable. Choose Delete worktree, then continue in this chat."
  );
}

/**
 * Undo (and the restore half of Retry) for a chat that works in an isolated
 * workspace.
 *
 * Restoring the whole tree to an older commit would also roll back other
 * chats' work that was merged into this workspace since then, and a commit
 * from the workspace branch must never be restored into the app's original
 * folder. Instead this reverts only the chat's own commits from the undone
 * turns (first-parent, non-merge), as one new commit in the workspace. The
 * merges that brought in other work are left alone, history is never
 * rewritten, and integration then carries the undo into the target branch.
 */
export async function undoIsolatedChatTurns({
  chatId,
  fromUserMessageId,
  requestIntegration: integrateNow = true,
}: {
  chatId: number;
  /** The first user message to remove; it and everything after go. */
  fromUserMessageId: number;
  /**
   * Merge the revert into the target now. Retry passes `false`: the turn it
   * starts next integrates the revert together with its own work.
   */
  requestIntegration?: boolean;
}): Promise<{ undoCommit: string | null }> {
  // Startup recovery may still be reconciling this worktree with Git.
  await chatWorkspaceService.waitForRecovery();
  const row = getWorkspaceForChat(chatId);
  if (row?.status === "dormant") {
    await chatWorkspaceService.restoreDormantWorkspace(row.id);
    // A refused Undo must not leave the restored checkout to the next sweep.
    recordWorkspaceActivity(row.id);
  }
  const workspace = getActiveWorkspaceForChat(chatId);
  if (!workspace) {
    const unavailableReason = getUnavailableWorkspaceUndoReason(chatId);
    if (unavailableReason) {
      throw new DyadError(unavailableReason, DyadErrorKind.Precondition);
    }
    throw new DyadError(
      "This chat doesn't have an isolated workspace",
      DyadErrorKind.NotFound,
    );
  }
  const releaseStreams = blockNewStreamsForChat(chatId);
  try {
    const releaseWorkspace =
      chatWorkspaceRegistry.tryClaimWorkspaceForIntegration(
        workspace.appId,
        workspace.id,
      );
    if (!releaseWorkspace) {
      throw new DyadError(
        "This chat's workspace is busy. Wait for the current response or merge step to finish, then try again.",
        DyadErrorKind.Conflict,
      );
    }
    try {
      return await runWorkspaceScopedOperation(
        {
          appId: workspace.appId,
          workspaceKey: workspaceRuntimeId(workspace.id),
          operation: "undo isolated chat turns",
          appResources: [
            readAppResource("app-path"),
            readAppResource("repository-ref"),
            "chat-content",
          ],
          workspaceResources: ["repository"],
        },
        async () => {
          await assertCanUndoChatTurn(chatId, fromUserMessageId);
          // A branch rename can finish while Undo waits for the app's ref claim.
          const { turns, blockedReason } = await getWorkspaceTurnsToUndo(
            getWorkspaceForChat(chatId) ?? workspace,
            fromUserMessageId,
          );
          if (blockedReason) {
            throw new DyadError(blockedReason, DyadErrorKind.Precondition);
          }
          const appPath = getWorkspaceAppPath(workspace);
          const health = await inspectRepositoryHealth({ path: appPath });
          if (health.operationInProgress) {
            throw new DyadError(
              `A Git ${health.operationInProgress} is in progress in this chat's workspace. Finish it before undoing.`,
              DyadErrorKind.Conflict,
            );
          }
          const commits: string[] = [];
          // The workspace's own preview rewrites lockfiles with no turn
          // left to commit them; those are not the chat's work, so keep them
          // (as integration does) rather than reverting them.
          const hasTurnLeftovers =
            !health.isClean && !(await commitInstallChanges(workspace));
          const headBeforeUndo = await getCurrentCommitHash({ path: appPath });
          if (hasTurnLeftovers) {
            // Like Undo in the app's folder, only an interrupted turn's
            // leftovers are undone with it. Any other uncommitted edit (one
            // made in the worktree outside Dyad) is not this chat's turn.
            const outcome = await getLatestTurnOutcome(
              chatId,
              fromUserMessageId,
            );
            if (outcome !== "cancelled" && outcome !== "errored") {
              throw new DyadError(
                "This chat's workspace has uncommitted changes that aren't from an interrupted response. Commit or discard them in the workspace folder, then try again.",
                DyadErrorKind.Conflict,
              );
            }
            // Keep them recoverable in a checkpoint, then undo them with the
            // turn they belong to. Staged from the worktree root: an app in
            // a subfolder can have changes outside it, which the status
            // above counts.
            await stageAllChanges(workspace.path);
            commits.push(
              await gitCommit({
                path: appPath,
                message:
                  "[Interrupted] Saved partial changes before undoing this chat's turn",
              }),
            );
          }
          let undoCommit: string | null;
          try {
            for (const turn of turns) {
              if (!turn.commitHash) continue;
              const own = turn.sourceCommitHash
                ? await listCommitsNotIn({
                    path: appPath,
                    from: turn.commitHash,
                    exclude: turn.sourceCommitHash,
                    firstParent: true,
                    noMerges: true,
                  })
                : [turn.commitHash];
              for (const commit of own) {
                if (!commits.includes(commit)) commits.push(commit);
              }
            }
            // On failure the revert leaves the files as they were before it.
            undoCommit = await revertCommitsAsOne({
              worktreePath: appPath,
              commits,
              message: [
                "Undo this chat's latest changes",
                "",
                `Reverts ${commits.length} commit${commits.length === 1 ? "" : "s"} made by this chat; work merged from other chats is kept.`,
                "",
                `Dyad-Chat: ${chatId}`,
                `Dyad-Workspace: ${workspace.branch}`,
              ].join("\n"),
            });
          } catch (error) {
            if (hasTurnLeftovers) {
              // Nothing was undone: put the interrupted edits back as they
              // were (uncommitted), so they never get merged as finished work.
              const reset = await execGit(
                ["reset", "--mixed", headBeforeUndo],
                appPath,
              );
              if (reset.exitCode !== 0) {
                throw new DyadError(
                  `Undo failed, and Dyad couldn't turn the interrupted response's saved edits back into uncommitted changes, so they are still in the "[Interrupted] Saved partial changes" commit on this chat's worktree branch. Undo error: ${error instanceof Error ? error.message : String(error)}. Reset error: ${reset.stderr.trim()}`,
                  // Keep the undo failure's classification (rules/dyad-errors.md).
                  error instanceof DyadError
                    ? error.kind
                    : DyadErrorKind.External,
                  { cause: error },
                );
              }
            }
            throw error;
          }
          db.transaction((tx) => {
            tx.delete(messages)
              .where(
                and(
                  eq(messages.chatId, chatId),
                  gte(messages.id, fromUserMessageId),
                ),
              )
              .run();
            // As with Undo in the app's folder: the CLI transcript still holds
            // the undone turns, so the next turn starts a fresh session from
            // the remaining visible history.
            tx.update(chats)
              .set({ claudeSessionId: null, claudeSessionState: null })
              .where(
                and(
                  eq(chats.id, chatId),
                  eq(chats.executionBackend, "claude-code"),
                ),
              )
              .run();
          });
          const integrated = await isWorkspaceIntegrated(
            getActiveWorkspaceForChat(chatId) ?? workspace,
          );
          // The undone work may already be in the target; merging the
          // revert carries the undo there too.
          return {
            undoCommit,
            requestIntegration: integrateNow && !integrated,
          };
        },
      ).then(({ undoCommit, requestIntegration }) => {
        if (!integrateNow && undoCommit) {
          // This pause outlasts a replacement turn that is cancelled, fails,
          // or never starts, so its reason must not claim a turn is running:
          // the next finished turn requests integration, and the paused
          // status offers Retry merge.
          workspaceIntegrationQueue.dispatch(workspace.id, {
            type: "PAUSE_PENDING_WORK",
            reason:
              "The previous response was undone in this worktree. Dyad merges that with the next response that finishes in this chat, or retry the merge to merge it now.",
          });
        }
        if (requestIntegration) {
          // After the workspace claim is released below, the queue picks it up.
          queueMicrotask(() =>
            workspaceIntegrationQueue.dispatch(workspace.id, {
              type: "REQUESTED",
              userInitiated: true,
            }),
          );
        }
        recordWorkspaceActivity(workspace.id);
        return { undoCommit };
      });
    } finally {
      releaseWorkspace();
    }
  } finally {
    releaseStreams();
    publishChatInvalidations(chatId, workspace.appId);
    publishWorkspaceChanged(workspace.appId);
  }
}
