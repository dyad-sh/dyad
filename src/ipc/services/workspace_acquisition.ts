import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { chatWorkspaceRegistry } from "./chat_workspace_registry";
import { chatWorkspaceService } from "./chat_workspace_service";
import {
  getActiveWorkspaceForChat,
  getWorkspaceForChat,
  recordWorkspaceActivity,
  type ChatWorkspaceRow,
} from "./chat_workspace_store";

/**
 * Explicit actions start with the workspace they observed, even if restoring
 * it has to wait. A deleted or replaced row must never redirect the action to
 * a different checkout. Turns already have their own lifetime reservations.
 */
export async function acquireWorkspace(
  expected: ChatWorkspaceRow,
  access: "read" | "undo",
) {
  const { appId, chatId, id } = expected;
  // Waits for startup recovery and checks the latest row even for actions
  // that saw an active checkout before the idle sweep won admission.
  await chatWorkspaceService.restoreDormantWorkspace(id);

  function current(): ChatWorkspaceRow {
    const row = getActiveWorkspaceForChat(chatId);
    if (row?.id === id && row.appId === appId && row.path === expected.path)
      return row;
    const record = getWorkspaceForChat(chatId);
    throw new DyadError(
      record?.id === id &&
        record.status === "unavailable" &&
        record.integrationDetail
        ? record.integrationDetail
        : "This chat's worktree is unavailable. Try again once it is ready, or choose Delete worktree.",
      DyadErrorKind.Precondition,
    );
  }

  // No await between identity verification, activity and reservation. Even
  // an Undo refused by its preconditions counts as a user action.
  const workspace = current();
  recordWorkspaceActivity(id);
  const release =
    access === "undo"
      ? chatWorkspaceRegistry.tryClaimWorkspaceForIntegration(appId, id)
      : chatWorkspaceRegistry.tryAddReader(appId, id);
  if (!release)
    throw new DyadError(
      "This chat's workspace is busy. Wait for the current operation to finish, then try again.",
      DyadErrorKind.Conflict,
    );
  return { workspace, current, release };
}
