export const WORKSPACE_REPAIR_INTENT_PREFIX = "workspace-integration:";
export const WORKSPACE_REPAIR_PROMPT_PREFIX =
  "[Dyad] Combine this chat's work with the latest changes";

export const WORKSPACE_REPAIR_HISTORY_REASON =
  "Conflict repairs are part of a merge and have no separate version to undo or restore.";

export function getTurnPrompt<T extends { role: string }>(
  messages: readonly T[],
  index = messages.length - 1,
): T | undefined {
  for (; index >= 0; index--) {
    if (messages[index].role === "user") return messages[index];
  }
}

export function isWorkspaceRepairPrompt(message?: {
  role: string;
  content: string;
  chatTurnIntentId?: string | null;
}): boolean {
  if (message?.role !== "user") return false;
  if (message.chatTurnIntentId) {
    return message.chatTurnIntentId.startsWith(WORKSPACE_REPAIR_INTENT_PREFIX);
  }
  // Forked histories omit delivery IDs. Recognize Dyad's generated prompt there.
  return (
    message.content.startsWith(WORKSPACE_REPAIR_PROMPT_PREFIX) &&
    message.content.includes("\n## Conflicting changes\n") &&
    message.content.includes("\n## How to resolve\n")
  );
}
