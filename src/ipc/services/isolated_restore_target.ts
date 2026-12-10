import { eq } from "drizzle-orm";
import { db } from "@/db";
import { messages } from "@/db/schema";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  parseDyadCommitTrailers,
  type DyadCommitOrigin,
} from "@/shared/dyad_commit_trailers";
import {
  execGit,
  gitCommitExists,
  gitCurrentBranch,
  withGitAuthor,
} from "@/ipc/utils/git_utils";
import {
  sameRestoreTargetKey,
  type IsolatedRestoreTargetKey,
} from "@/version_preview/state";
import { getWorkspaceForChat } from "./chat_workspace_store";
import { isInstallWrittenFile } from "./workspace_integration_queue";

/**
 * Restore code & fork chat for a chat that worked in an isolated worktree.
 *
 * Such a chat's turns reach the app's branch as squash commits, so the app
 * never had a version "just before" a turn on its own branch, and the turn's
 * own checkpoints live on the worktree branch. Restoring there would publish
 * unmerged work. Instead the whole app is restored to the point just before
 * the turn's changes landed: the parent `P` of the squash `S` that contains
 * it, plus the earlier turns that landed in the same squash (rebuilt on `P`).
 * Everything that landed later is rolled back by one revert commit on the
 * branch, so it all stays recoverable from Version History.
 */

/** A turn of the chat whose prompt is being restored. */
export interface RestoreMessage {
  id: number;
  role: "user" | "assistant";
  commitHash: string | null;
  sourceCommitHash: string | null;
}

/**
 * What the user confirmed, compared again when the restore runs: a change to
 * any of these means the impact shown in the dialog is no longer accurate.
 * `target` is the version restored to, or the tree rebuilt for it.
 */
export type { IsolatedRestoreTargetKey };
export { sameRestoreTargetKey };

export type IsolatedRestoreTarget =
  /** A version that is already on the branch: `P`, or `S` itself. */
  | { kind: "version"; commit: string }
  /** `P` plus the earlier turns of the same squash, rebuilt as a tree. */
  | { kind: "rebuilt"; tree: string };

export interface IsolatedRestorePlan {
  key: IsolatedRestoreTargetKey;
  branch: string;
  tip: string;
  squash: string;
  /** The squash's only parent: the branch just before it landed. */
  parent: string;
  /** Chat whose worktree made the squash (the original one for a fork). */
  sourceChatId: number;
  target: IsolatedRestoreTarget;
  /** Earlier responses from the same squash that the restore keeps. */
  keptTurnCount: number;
  /** Their message ids (in the source chat), oldest first. */
  keptTurnIds: number[];
  /** Responses from the same squash that the restore rolls back. */
  droppedTurnCount: number;
  /** Commits on the branch after the squash, all rolled back. */
  laterCommitCount: number;
  /** Of those, commits that did not come from this chat. */
  laterOtherCommitCount: number;
}

export type RestoreToMessageResolution =
  /** Written in the app's own folder: the ordinary restore applies. */
  | { kind: "shared" }
  | { kind: "unavailable"; reason: string }
  | { kind: "isolated"; plan: IsolatedRestorePlan };

const unavailable = (reason: string): RestoreToMessageResolution => ({
  kind: "unavailable",
  reason,
});

const MISSING_HISTORY_REASON =
  "Dyad can't find the history it needs to rebuild the app as it was before this message, so restoring the code isn't available. Fork chat only still works.";
const NO_CODE_CHANGES_REASON =
  "This chat hasn't merged any code changes into the app, so there's no earlier version to restore. Fork chat only still works.";

function notLandedReason(branch: string): string {
  return `This response's changes haven't been merged into \`${branch}\`, so restoring the app to before them isn't available. Fork chat only still works.`;
}

function ambiguousReason(branch: string): string {
  return `Dyad can't tell which commit on \`${branch}\` holds this response's changes, so restoring the code isn't available. Fork chat only still works.`;
}

function unsplittableReason(branch: string): string {
  return `This response was merged into \`${branch}\` together with earlier responses of this chat, and Dyad can't separate their changes reliably, so restoring the code isn't available. Fork chat only still works.`;
}

/** Ids compared with `id <` / `id <=` are message ids of the source chat. */
function sortedUnique(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** A commit's `Dyad-*` trailers, or null when the commit is missing. */
export async function readCommitOrigin(
  appPath: string,
  commit: string,
): Promise<DyadCommitOrigin | null> {
  if (!(await gitCommitExists({ path: appPath, commitHash: commit }))) {
    return null;
  }
  const result = await execGit(
    ["show", "-s", "--format=%B", commit, "--"],
    appPath,
  );
  if (result.exitCode !== 0) return null;
  return parseDyadCommitTrailers(result.stdout);
}

async function revParse(appPath: string, ref: string): Promise<string | null> {
  const result = await execGit(
    ["rev-parse", "--verify", "--quiet", ref],
    appPath,
  );
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/**
 * Merges `ours` and `theirs` without touching any checkout or ref, like the
 * merge integration makes in a worktree. Returns the result's tree, or null
 * when the merge conflicts.
 */
async function mergeTrees(
  appPath: string,
  ours: string,
  theirs: string,
): Promise<string | null> {
  const result = await execGit(
    ["merge-tree", "--write-tree", "--no-messages", ours, theirs],
    appPath,
  );
  // 0: clean, 1: conflicts; anything else is a failure to merge at all.
  if (result.exitCode === 1) return null;
  if (result.exitCode !== 0) {
    throw new DyadError(
      `Could not combine the app's history: ${result.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }
  return result.stdout.split("\n")[0].trim() || null;
}

async function changedPathsBetweenTrees(
  appPath: string,
  a: string,
  b: string,
): Promise<string[]> {
  const result = await execGit(
    ["diff-tree", "-r", "--name-only", "-z", "--no-renames", a, b, "--"],
    appPath,
  );
  if (result.exitCode !== 0) {
    throw new DyadError(
      `Could not compare the app's history: ${result.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }
  return result.stdout.split("\0").filter(Boolean);
}

interface LoggedCommit {
  oid: string;
  parents: string[];
  origin: DyadCommitOrigin;
}

/** First-parent commits of `range`, newest first, with their trailers. */
async function logFirstParent(
  appPath: string,
  range: string[],
  grep?: string,
): Promise<LoggedCommit[]> {
  const result = await execGit(
    [
      "log",
      "--first-parent",
      "-z",
      "--format=%H%x00%P%x00%B",
      // `--grep` matches any line, the subject included, so it only narrows
      // the candidates; the trailer parser decides.
      ...(grep ? ["--fixed-strings", `--grep=${grep}`] : []),
      ...range,
      "--",
    ],
    appPath,
  );
  if (result.exitCode !== 0) {
    throw new DyadError(
      `Could not read the app's history: ${result.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }
  const fields = result.stdout.split("\0");
  const commits: LoggedCommit[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const oid = fields[i].trim();
    if (!oid) continue;
    commits.push({
      oid,
      parents: fields[i + 1].trim().split(" ").filter(Boolean),
      origin: parseDyadCommitTrailers(fields[i + 2]),
    });
  }
  return commits;
}

/**
 * The checkpoint of a turn the squash names, from its message (message ids
 * are unique across chats) or from a copy of it in this chat (a fork copies
 * `commitHash`, and the checkpoint's own trailers name the original turn).
 */
async function findTurnCheckpoint({
  appPath,
  sourceChatId,
  turnId,
  chatMessages,
}: {
  appPath: string;
  sourceChatId: number;
  turnId: number;
  chatMessages: readonly RestoreMessage[];
}): Promise<string | null> {
  const original = await db.query.messages.findFirst({
    columns: { chatId: true, commitHash: true },
    where: eq(messages.id, turnId),
  });
  if (original?.chatId === sourceChatId && original.commitHash) {
    return original.commitHash;
  }
  for (const message of [...chatMessages].reverse()) {
    if (message.role !== "assistant" || !message.commitHash) continue;
    const origin = await readCommitOrigin(appPath, message.commitHash);
    if (
      origin?.chatId === sourceChatId &&
      origin.turnMessageIds.includes(turnId)
    ) {
      return message.commitHash;
    }
  }
  return null;
}

/**
 * Decides how restoring the app's code to just before the user message at
 * `targetIndex` works for this chat, and for a chat whose changes reached
 * the branch from a worktree, what the app would look like and what the
 * restore would roll back. Only reads Git (writing no ref), so the dialog
 * can show the result and the restore can check it again under its claims.
 *
 * `targetBranchName` is the branch a detached Version History preview
 * returns to; the app's checked-out branch is used otherwise.
 */
export async function resolveRestoreToMessageTarget({
  appPath,
  chatId,
  chatMessages,
  targetIndex,
  targetBranchName,
}: {
  appPath: string;
  chatId: number;
  /** The chat's messages, ordered by id. */
  chatMessages: readonly RestoreMessage[];
  targetIndex: number;
  targetBranchName?: string | null;
}): Promise<RestoreToMessageResolution> {
  // The first response from this prompt on that changed code. A response
  // that changed nothing has no landing of its own: the app before it is
  // the app before the next change.
  const boundary = chatMessages
    .slice(targetIndex + 1)
    .find((message) => message.role === "assistant" && message.commitHash);
  // Otherwise the app just after the last change before this prompt.
  const previous = chatMessages
    .slice(0, targetIndex)
    .reverse()
    .find((message) => message.role === "assistant" && message.commitHash);
  const anchor = boundary
    ? { message: boundary, keep: "before" as const }
    : previous
      ? { message: previous, keep: "through" as const }
      : null;
  const hasWorkspace = getWorkspaceForChat(chatId) !== undefined;
  if (!anchor) {
    return hasWorkspace
      ? unavailable(NO_CODE_CHANGES_REASON)
      : { kind: "shared" };
  }

  const checkpoint = anchor.message.commitHash!;
  const checkpointOrigin = await readCommitOrigin(appPath, checkpoint);
  if (!checkpointOrigin) {
    // Without the checkpoint, nothing says where its changes went. Unless
    // the chat never worked in a worktree, refuse rather than guess.
    const sourceOrigin = anchor.message.sourceCommitHash
      ? await readCommitOrigin(appPath, anchor.message.sourceCommitHash)
      : null;
    return hasWorkspace || (sourceOrigin?.chatId ?? null) !== null
      ? unavailable(MISSING_HISTORY_REASON)
      : { kind: "shared" };
  }
  // Only commits written in a worktree carry `Dyad-Chat`; one written in
  // the app's folder is on the branch and restores as usual.
  const sourceChatId = checkpointOrigin.chatId;
  if (sourceChatId === null) return { kind: "shared" };
  // The original turn's identity: a fork's copied messages have new ids,
  // but the checkpoint (copied as `commitHash`) still names its turn.
  const anchorTurnId =
    checkpointOrigin.turnMessageIds[0] ??
    (sourceChatId === chatId ? anchor.message.id : null);
  if (anchorTurnId === null) return unavailable(MISSING_HISTORY_REASON);

  const currentBranch = await gitCurrentBranch({ path: appPath });
  if (currentBranch && targetBranchName && currentBranch !== targetBranchName) {
    return unavailable(
      `The app is on \`${currentBranch}\`, not \`${targetBranchName}\`. Switch back to \`${targetBranchName}\` to restore its code.`,
    );
  }
  const branch = currentBranch ?? targetBranchName ?? null;
  if (!branch) {
    return unavailable(
      "The app isn't on a branch. Close the version preview to return to your branch, then try again.",
    );
  }
  // A different checked-out branch must never receive the revert.
  const workspace = getWorkspaceForChat(sourceChatId);
  if (workspace && workspace.targetBranch !== branch) {
    return unavailable(
      `This chat's work merges into \`${workspace.targetBranch}\`, but the app is on \`${branch}\`. Switch the app back to \`${workspace.targetBranch}\` to restore its code.`,
    );
  }
  const tip = await revParse(appPath, `refs/heads/${branch}^{commit}`);
  if (!tip) {
    return unavailable(`Dyad can't find the branch \`${branch}\`.`);
  }

  // The squash that landed the turn. It was made after the turn started, so
  // it is never an ancestor of the turn's starting commit.
  const anchorSource = anchor.message.sourceCommitHash;
  const excludeSource =
    anchorSource &&
    (await gitCommitExists({ path: appPath, commitHash: anchorSource }))
      ? [`^${anchorSource}`]
      : [];
  const candidates = (
    await logFirstParent(
      appPath,
      [tip, ...excludeSource],
      `Dyad-Chat: ${sourceChatId}`,
    )
  ).filter(
    ({ oid, origin }) =>
      oid !== checkpoint &&
      origin.chatId === sourceChatId &&
      origin.workspaceBranch !== null &&
      origin.turnMessageIds.includes(anchorTurnId),
  );
  if (candidates.length === 0) return unavailable(notLandedReason(branch));
  if (candidates.length > 1) return unavailable(ambiguousReason(branch));
  const [squash] = candidates;
  // A squash is made with `commit-tree` on top of the target: one parent.
  if (squash.parents.length !== 1) return unavailable(ambiguousReason(branch));
  // The squash and the checkpoint name the same worktree.
  if (
    checkpointOrigin.workspaceBranch &&
    squash.origin.workspaceBranch !== checkpointOrigin.workspaceBranch
  ) {
    return unavailable(ambiguousReason(branch));
  }
  const parent = squash.parents[0];

  const squashTurns = sortedUnique(squash.origin.turnMessageIds);
  const kept = squashTurns.filter((id) =>
    anchor.keep === "before" ? id < anchorTurnId : id <= anchorTurnId,
  );
  const droppedTurnCount = squashTurns.length - kept.length;

  let target: IsolatedRestoreTarget;
  if (kept.length === 0) {
    target = { kind: "version", commit: parent };
  } else if (droppedTurnCount === 0) {
    target = { kind: "version", commit: squash.oid };
  } else {
    const rebuilt = await rebuildKeptTurns({
      appPath,
      chatMessages,
      sourceChatId,
      squash: squash.oid,
      parent,
      lastTurnId: squashTurns.at(-1)!,
      // Everything the worktree had just before the anchor's changes (or,
      // when keeping the anchor, just after them).
      cut:
        anchor.keep === "before"
          ? anchor.message.sourceCommitHash
          : anchor.message.commitHash,
      branch,
    });
    if ("reason" in rebuilt) return unavailable(rebuilt.reason);
    target = rebuilt.target;
  }

  const later = await logFirstParent(appPath, [`${squash.oid}..${tip}`]);
  const plan: IsolatedRestorePlan = {
    key: {
      branch,
      tip,
      squash: squash.oid,
      target: target.kind === "version" ? target.commit : target.tree,
    },
    branch,
    tip,
    squash: squash.oid,
    parent,
    sourceChatId,
    target,
    keptTurnCount: kept.length,
    keptTurnIds: kept,
    droppedTurnCount,
    laterCommitCount: later.length,
    laterOtherCommitCount: later.filter(
      ({ origin }) => origin.chatId !== sourceChatId,
    ).length,
  };
  return { kind: "isolated", plan };
}

/**
 * The squash's parent plus the changes the worktree had made by `cut`,
 * merged without a checkout the way integration merges. Only offered when
 * merging the squash's last turn the same way reproduces the squash (apart
 * from lockfiles an install rewrote after that turn): otherwise a conflict
 * repair or other edit blended the turns, and the split would be a guess.
 */
async function rebuildKeptTurns({
  appPath,
  chatMessages,
  sourceChatId,
  squash,
  parent,
  lastTurnId,
  cut,
  branch,
}: {
  appPath: string;
  chatMessages: readonly RestoreMessage[];
  sourceChatId: number;
  squash: string;
  parent: string;
  lastTurnId: number;
  cut: string | null;
  branch: string;
}): Promise<{ target: IsolatedRestoreTarget } | { reason: string }> {
  if (!cut || !(await gitCommitExists({ path: appPath, commitHash: cut }))) {
    return { reason: MISSING_HISTORY_REASON };
  }
  const lastCheckpoint = await findTurnCheckpoint({
    appPath,
    sourceChatId,
    turnId: lastTurnId,
    chatMessages,
  });
  if (
    !lastCheckpoint ||
    !(await gitCommitExists({ path: appPath, commitHash: lastCheckpoint }))
  ) {
    return { reason: MISSING_HISTORY_REASON };
  }
  const replayed = await mergeTrees(appPath, parent, lastCheckpoint);
  if (!replayed) return { reason: unsplittableReason(branch) };
  const squashTree = (await revParse(appPath, `${squash}^{tree}`))!;
  const unexplained = (
    await changedPathsBetweenTrees(appPath, replayed, squashTree)
  ).filter((file) => !isInstallWrittenFile(file));
  if (unexplained.length > 0) return { reason: unsplittableReason(branch) };

  const tree = await mergeTrees(appPath, parent, cut);
  if (!tree) return { reason: unsplittableReason(branch) };
  // The kept turns may add up to nothing (or to everything).
  if (tree === (await revParse(appPath, `${parent}^{tree}`))) {
    return { target: { kind: "version", commit: parent } };
  }
  if (tree === squashTree) {
    return { target: { kind: "version", commit: squash } };
  }
  return { target: { kind: "rebuilt", tree } };
}

const CANDIDATE_REF_PREFIX = "refs/dyad/restore-candidates/";

/**
 * Commits a rebuilt version on top of the squash's parent, off every branch,
 * and keeps it reachable under a private ref until `release` is called (on
 * every exit): Git may prune an unreachable commit, and the restore checks
 * it out and resets to it. Like a new worktree branch, the ref is additive.
 */
export async function createRebuiltVersion({
  appPath,
  plan,
  name,
}: {
  appPath: string;
  plan: IsolatedRestorePlan;
  /** Unique per restore, so concurrent restores never share a ref. */
  name: string;
}): Promise<{ commit: string; release: () => Promise<void> }> {
  if (plan.target.kind !== "rebuilt") {
    throw new Error("Only a rebuilt restore target needs a commit");
  }
  const message = [
    "Rebuilt version before a chat's restored message",
    "",
    `The app at ${plan.parent.slice(0, 10)} with the ${plan.keptTurnCount} earlier response${plan.keptTurnCount === 1 ? "" : "s"} of ${plan.squash.slice(0, 10)} that the restore keeps.`,
  ].join("\n");
  const created = await execGit(
    await withGitAuthor([
      "commit-tree",
      plan.target.tree,
      "-p",
      plan.parent,
      "-m",
      message,
    ]),
    appPath,
  );
  if (created.exitCode !== 0) {
    throw new DyadError(
      `Could not prepare the restored version: ${created.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }
  const commit = created.stdout.trim();
  const ref = `${CANDIDATE_REF_PREFIX}${name}`;
  const kept = await execGit(["update-ref", ref, commit], appPath);
  if (kept.exitCode !== 0) {
    throw new DyadError(
      `Could not prepare the restored version: ${kept.stderr.trim()}`,
      DyadErrorKind.External,
    );
  }
  return {
    commit,
    release: async () => {
      await execGit(["update-ref", "-d", ref], appPath).catch(() => undefined);
    },
  };
}

/**
 * Removes rebuilt versions a restore interrupted by a restart left behind.
 * The restore's own revert commit (if it got that far) holds its files.
 */
export async function releaseStaleRebuiltVersions(
  appPath: string,
): Promise<void> {
  const listed = await execGit(
    ["for-each-ref", "--format=%(refname)", CANDIDATE_REF_PREFIX],
    appPath,
  );
  if (listed.exitCode !== 0) return;
  for (const ref of listed.stdout.split("\n").map((line) => line.trim())) {
    if (ref.startsWith(CANDIDATE_REF_PREFIX)) {
      await execGit(["update-ref", "-d", ref], appPath).catch(() => undefined);
    }
  }
}
