import type { RestoreToMessageEligibility } from "@/ipc/types";

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * What "Restore code & fork chat" changes for a message whose changes
 * reached the app's branch from an isolated chat's worktree: the whole app
 * goes back to just before they landed, which also rolls back whatever
 * landed after them, other chats' changes included.
 */
export function IsolatedRestoreImpact({
  target,
}: {
  target: Extract<RestoreToMessageEligibility, { kind: "isolated" }>;
}) {
  const branch = <code className="text-xs">{target.key.branch}</code>;
  // The restored message's own response is one of the dropped responses.
  const laterResponses = Math.max(target.droppedTurnCount - 1, 0);
  // Kept responses whose prompts no longer exist (their messages were
  // deleted): say so, so the list does not read as complete.
  const unlistedKeptPrompts = Math.max(
    target.keptTurnCount - target.keptPrompts.length,
    0,
  );
  return (
    <ul
      data-testid="restore-code-impact"
      className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground"
    >
      <li>
        Restores the whole app on {branch} to just before this message's changes
        were merged.
      </li>
      {target.keptTurnCount > 0 && (
        <li data-testid="restore-code-kept-turns">
          Keeps the {plural(target.keptTurnCount, "earlier response")} merged
          together with it
          {target.keptPrompts.length > 0
            ? `: ${target.keptPrompts.map((prompt) => `“${prompt}”`).join(", ")}${unlistedKeptPrompts > 0 ? `, and ${unlistedKeptPrompts} more` : ""}.`
            : "."}
        </li>
      )}
      {laterResponses > 0 && (
        <li>
          Also rolls back {plural(laterResponses, "later response")} of this
          chat merged together with it.
        </li>
      )}
      {target.laterCommitCount > 0 && (
        <li
          data-testid="restore-code-later-commits"
          className="font-medium text-amber-600 dark:text-amber-500"
        >
          This also rolls back {plural(target.laterCommitCount, "later commit")}{" "}
          on {branch}
          {target.laterOtherCommitCount > 0
            ? ", including changes from other chats"
            : ""}
          .
        </li>
      )}
      {target.rebuilt && (
        <li>
          Dyad rebuilds that version and checks it (install, type-check, build,
          and tests) before restoring, which can take a few minutes.
        </li>
      )}
      {target.database === "restored" && (
        <li>The database is restored to that version too.</li>
      )}
      {target.database === "code-only" && (
        <li data-testid="restore-code-only">
          Only the code is restored; the database stays as it is, because Dyad
          has no database snapshot for{" "}
          {target.rebuilt ? "a rebuilt version" : "that version"}.
        </li>
      )}
      <li>Every later version stays in Version History.</li>
    </ul>
  );
}
