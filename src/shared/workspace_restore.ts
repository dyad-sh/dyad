/**
 * Why a chat in an isolated workspace can't restore the app's code to one of
 * its messages: its checkpoints live on the worktree's branch, so restoring
 * one into the app's folder would publish unmerged work and roll back other
 * chats' merged changes. The main process refuses such a restore with this
 * text, and the chat's restore dialog shows it next to the disabled action.
 */
export const ISOLATED_WORKSPACE_RESTORE_REASON =
  "This chat works in an isolated workspace, so restoring the app to one of its messages isn't available. Use Undo on its latest response, or restore from the Version history.";
