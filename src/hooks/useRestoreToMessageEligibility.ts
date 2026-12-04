import { useQuery } from "@tanstack/react-query";
import { ipc } from "@/ipc/types";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Whether "Restore code & fork chat" can restore the app's code to just
 * before a user message, and what it would change, for the restore dialog.
 * Part of the app's versions: a commit on the branch refreshes it.
 */
export function useRestoreToMessageEligibility({
  appId,
  chatId,
  messageId,
  targetBranchName,
  enabled,
}: {
  appId: number | null;
  chatId: number | null;
  messageId: number;
  /** The branch a detached Version History preview returns to. */
  targetBranchName: string | null;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: queryKeys.versions.restoreToMessageEligibility({
      appId,
      chatId,
      messageId,
      targetBranchName,
    }),
    queryFn: () =>
      ipc.version.getRestoreToMessageEligibility({
        appId: appId!,
        chatId: chatId!,
        messageId,
        ...(targetBranchName ? { targetBranchName } : {}),
      }),
    enabled: enabled && appId !== null && chatId !== null,
    // The dialog decides from Git as it is now, every time it opens.
    staleTime: 0,
    retry: false,
    networkMode: "always",
  });
}
