import type { QueuedMessageItem } from "@/atoms/chatAtoms";

/** `@app:` mentions add apps to the turn, which a running turn cannot do. */
const APP_MENTION = /@app:/i;

/**
 * Whether a queued message can be handed to a running Claude Code turn
 * ("Send now"). Steering writes the text straight into the turn, so only a
 * message that needs nothing from Dyad's per-message processing qualifies:
 *
 * - plain text, without attachments, selected components or a redo;
 * - meant for Agent mode, the only mode that runs native turns;
 * - no `@app:` mentions and no leading slash command, which Dyad expands
 *   before a message is sent.
 *
 * Everything else waits for its own turn.
 */
export function canSendQueuedMessageNow(message: QueuedMessageItem): boolean {
  const prompt = message.prompt.trim();
  return (
    (message.editable ?? true) &&
    (message.removable ?? true) &&
    !message.redo &&
    !message.attachments?.length &&
    !message.selectedComponents?.length &&
    (message.requestedChatMode == null ||
      message.requestedChatMode === "local-agent") &&
    !APP_MENTION.test(prompt) &&
    !prompt.startsWith("/") &&
    prompt.length > 0
  );
}
