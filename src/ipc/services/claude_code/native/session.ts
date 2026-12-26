import type { ClaudeSessionManifest } from "../usage_checkpoint";

export interface ClaudeSessionPlan {
  /** Resume an existing CLI session instead of starting a new one. */
  resume: boolean;
  /** Session id to pass to the CLI (`--resume` or `--session-id`). */
  sessionId: string;
  /** Whether this session uses continuity rules from now on. */
  continuity: boolean;
  /** Why a resumable session was not resumed (diagnostics only). */
  reason?: "interrupted" | "changed" | "history-changed";
}

/**
 * Decide how a Claude Code turn continues its CLI session.
 *
 * Strict sessions (the original behavior) resume only when the app, the
 * system prompt and the tool schemas are unchanged. Continuity sessions
 * (native tools enabled now, or at any point in this session) resume across
 * prompt, tool and mode changes; only the app must match.
 *
 * A session is never rewound. When Dyad's history no longer contains the
 * message the session last answered, the next turn starts a fresh session
 * from Dyad's history instead. Undo and restore already reset the session
 * themselves; this covers any other path that removes messages.
 */
export function planClaudeSession({
  chat,
  manifest,
  strictFingerprint,
  appFingerprint,
  continuityRequested,
  assistantMessageIds,
  currentMessageId,
  newSessionId,
}: {
  chat: { claudeSessionId: string | null; claudeSessionState: string | null };
  manifest: Partial<ClaudeSessionManifest>;
  strictFingerprint: string;
  appFingerprint: string;
  /** Native tools are enabled for this user. */
  continuityRequested: boolean;
  /** Ids of this chat's assistant messages before the current turn, oldest
   * first. */
  assistantMessageIds: readonly number[];
  /** The assistant message this turn writes. A second pass of the same turn
   * (e.g. a todo follow-up) continues the session it already answered in. */
  currentMessageId: number;
  newSessionId: () => string;
}): ClaudeSessionPlan {
  const continuity = continuityRequested || manifest.continuity === true;
  const fresh = (reason?: ClaudeSessionPlan["reason"]): ClaudeSessionPlan => ({
    resume: false,
    sessionId: newSessionId(),
    continuity,
    ...(reason ? { reason } : {}),
  });
  const resumable =
    chat.claudeSessionState === "ready" &&
    !!chat.claudeSessionId &&
    chat.claudeSessionId === manifest.sessionId &&
    manifest.usageBaseline !== undefined;
  if (!resumable)
    return fresh(chat.claudeSessionId ? "interrupted" : undefined);
  const matches = continuity
    ? manifest.appFingerprint === appFingerprint
    : manifest.fingerprint === strictFingerprint;
  if (!matches) return fresh("changed");
  const answered = manifest.lastMessageId;
  if (
    continuity &&
    answered !== undefined &&
    answered !== currentMessageId &&
    !assistantMessageIds.includes(answered)
  )
    return fresh("history-changed");
  return { resume: true, sessionId: chat.claudeSessionId!, continuity };
}
