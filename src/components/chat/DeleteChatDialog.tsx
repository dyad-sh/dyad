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
import { useChatWorkspaceStatus } from "@/hooks/useChatWorkspace";
import { useTranslation } from "react-i18next";

interface DeleteChatDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirmDelete: () => void;
  chatTitle?: string;
  /** The chat being deleted, to warn when its worktree holds unmerged work. */
  chatId?: number | null;
  appId?: number | null;
}

export function DeleteChatDialog({
  isOpen,
  onOpenChange,
  onConfirmDelete,
  chatTitle,
  chatId,
  appId,
}: DeleteChatDialogProps) {
  const { t } = useTranslation("chat");
  const { t: tc } = useTranslation("common");
  const workspace = useChatWorkspaceStatus(
    isOpen ? (appId ?? null) : null,
    chatId ?? undefined,
  );
  const status = workspace.data;
  // Deleting a chat removes its worktree: a pending merge stops, and edits
  // that were never committed are deleted. Warn when Git can't tell, too.
  const hasUnmergedWork = status?.hasUnmergedWork || workspace.isError;
  // Name branches only when the lookup returned them; never guess `main`.
  const target = status?.targetBranch;
  const branch = status?.branch;

  return (
    <AlertDialog open={isOpen} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("deleteChat")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("deleteChatConfirmation", { title: chatTitle || "this chat" })}
            {/* Say nothing about the code until the lookup answers. */}
            {hasUnmergedWork ? (
              <>
                <br />
                <br />
                <strong data-testid="delete-chat-unmerged-warning">
                  {target && branch
                    ? t("deleteChatUnmergedNote", { target, branch })
                    : t("deleteChatUnknownWorkNote")}
                </strong>
              </>
            ) : status || chatId == null ? (
              <>
                <br />
                <br />
                <strong>{t("deleteChatNote")}</strong>
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirmDelete}
            className="bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white dark:hover:bg-red-700"
          >
            {t("deleteChat")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
