import type { QueuedMessageItem } from "@/atoms/chatAtoms";

/**
 * References Dyad expands before sending a message: `@app:` mentions,
 * saved prompts (`@prompt:12`), media (`@media:logo.png`) and skills
 * (`/webapp-testing`, anywhere in the text).
 */
const EXPANDED_REFERENCE =
  /@app:|@prompt:\d|@media:|(?:^|\s)\/[a-zA-Z0-9-]+(?=\s|$)/i;

/**
 * Whether a queued message can be handed to a running Claude Code turn
 * ("Send now"). Steering writes the text straight into the turn, so only a
 * message that needs nothing from Dyad's per-message processing qualifies:
 *
 * - plain text, without attachments, selected components or a redo;
 * - meant for Agent mode, the only mode that runs native turns;
 * - no references Dyad expands before a message is sent.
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
    !EXPANDED_REFERENCE.test(prompt) &&
    prompt.length > 0
  );
}
