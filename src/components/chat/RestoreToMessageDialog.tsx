import { useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { buttonVariants } from "@/components/ui/button";
import { useRestoreToMessageEligibility } from "@/hooks/useRestoreToMessageEligibility";
import { WORKSPACE_REPAIR_HISTORY_REASON } from "@/shared/workspace_repair_turn";
import {
  sameRestoreTargetKey,
  type IsolatedRestoreTargetKey,
} from "@/version_preview/state";
import { IsolatedRestoreImpact } from "./IsolatedRestoreImpact";

/**
 * Confirms "Restore code & fork chat" or "Fork chat only" for a user
 * message. While open, it asks the main process how the code would be
 * restored: as usual, unavailable (and why), or, for a message whose
 * changes reached the app's branch from a worktree, what the whole-app
 * restore rolls back. Confirming such a restore checks that impact again and
 * passes it along, so the restore refuses if it changed.
 */
export function RestoreToMessageDialog({
  open,
  onOpenChange,
  appId,
  chatId,
  messageId,
  isRepairTurn,
  canRestore,
  isStreaming,
  restoreTargetBranch,
  onRestore,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  appId: number | null;
  chatId: number | null;
  messageId: number;
  isRepairTurn: boolean;
  /** Version operations are ready (the version-preview connection). */
  canRestore: boolean;
  isStreaming: boolean;
  /** The branch a detached Version History preview returns to. */
  restoreTargetBranch: string | null;
  onRestore: (
    restoreCodebase: boolean,
    expectedIsolatedTarget?: IsolatedRestoreTargetKey,
  ) => void;
}) {
  // The restore's impact changed between showing it and confirming it.
  const [impactChanged, setImpactChanged] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  // Set once the dialog closes (Cancel, Escape, "Fork chat only") or
  // unmounts: a recheck that settles afterwards must not restore the code.
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
    };
  }, []);
  const eligibility = useRestoreToMessageEligibility({
    appId,
    chatId,
    messageId,
    targetBranchName: restoreTargetBranch,
    enabled: open && !isRepairTurn,
  });
  const restoreTarget = eligibility.data;
  // Why "Restore code & fork chat" is unavailable (the dialog says so);
  // forking the chat alone still works.
  const unavailableReason = isRepairTurn
    ? WORKSPACE_REPAIR_HISTORY_REASON
    : restoreTarget?.kind === "unavailable"
      ? restoreTarget.reason
      : eligibility.isError
        ? `Dyad couldn't check what restoring the code would change: ${eligibility.error.message}`
        : null;
  // Decided from a read made since the dialog opened. Not `!isFetching`: a
  // background refetch (window focus) would disable the button mid-click.
  // A failed refetch keeps its stale data, so an error disables it too.
  const isRestoreCodeReady =
    !isRepairTurn &&
    eligibility.isFetchedAfterMount &&
    !eligibility.isError &&
    (restoreTarget?.kind === "shared" || restoreTarget?.kind === "isolated");

  const handleRestoreCode = async () => {
    if (!isRestoreCodeReady || !restoreTarget) return;
    if (restoreTarget.kind !== "isolated") {
      onRestore(true);
      return;
    }
    // Confirm exactly the impact shown: if the branch moved (or the target
    // changed) since, show the new impact and ask again.
    setIsConfirming(true);
    try {
      const { data: latest } = await eligibility.refetch();
      if (closedRef.current) return;
      if (
        latest?.kind === "isolated" &&
        sameRestoreTargetKey(latest.key, restoreTarget.key)
      ) {
        onRestore(true, latest.key);
        return;
      }
      setImpactChanged(true);
    } finally {
      setIsConfirming(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    closedRef.current = !next;
    onOpenChange(next);
    if (!next) setImpactChanged(false);
  };

  const handleForkOnly = () => {
    closedRef.current = true;
    onRestore(false);
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isRepairTurn
              ? "Fork before this repair?"
              : "Restore to this point?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isRepairTurn ? (
              <>
                {WORKSPACE_REPAIR_HISTORY_REASON} You can fork the conversation
                up to this point.
              </>
            ) : (
              <>
                A new chat will be created with the messages up to this point.
                Your current chat is preserved and won't be changed.{" "}
                {unavailableReason ? (
                  <span data-testid="restore-code-unavailable-reason">
                    {unavailableReason}
                  </span>
                ) : restoreTarget?.kind === "isolated" ? (
                  <>
                    "Restore code & fork chat" rolls the app back as described
                    below; "Fork chat only" leaves your files untouched.
                  </>
                ) : restoreTarget?.kind === "shared" ? (
                  <>
                    Choose "Restore code & fork chat" to also roll the codebase
                    back to how it was before this message, or "Fork chat only"
                    to leave your files untouched.
                  </>
                ) : (
                  <span data-testid="restore-code-checking">
                    Checking what restoring the code would change…
                  </span>
                )}
              </>
            )}
          </AlertDialogDescription>
          {!unavailableReason && restoreTarget?.kind === "isolated" && (
            <IsolatedRestoreImpact target={restoreTarget} />
          )}
          {impactChanged && (
            <p
              data-testid="restore-impact-changed"
              className="mt-2 text-sm font-medium text-amber-600 dark:text-amber-500"
            >
              The app changed while this was open. Review what restoring changes
              now, then confirm again.
            </p>
          )}
          {isStreaming && !unavailableReason && (
            <p className="mt-2 text-sm font-medium text-amber-600 dark:text-amber-500">
              A generation is in progress. "Restore code & fork chat" will stop
              it first; "Fork chat only" leaves it running.
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col sm:flex-col sm:justify-normal">
          {/* Not a dialog Close: an isolated restore rechecks its impact
              first and keeps the dialog open if it changed. */}
          <button
            type="button"
            data-testid="confirm-restore-to-message-button"
            className={`${buttonVariants()} w-full`}
            disabled={!canRestore || !isRestoreCodeReady || isConfirming}
            onClick={() => void handleRestoreCode()}
          >
            Restore code & fork chat
          </button>
          {/* One choice at a time: while the code restore rechecks its
              impact, it is still the pending choice. Cancel stays enabled
              and abandons it. */}
          <AlertDialogAction
            data-testid="fork-chat-button"
            className={`${buttonVariants({ variant: "outline" })} w-full text-foreground`}
            disabled={!canRestore || isConfirming}
            onClick={handleForkOnly}
          >
            Fork chat only
          </AlertDialogAction>
          <AlertDialogCancel className="w-full">Cancel</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
