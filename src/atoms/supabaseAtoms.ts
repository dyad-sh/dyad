import { atom } from "jotai";
import type { EdgeLogPollCursor } from "@/lib/supabase_edge_log_poll";

/**
 * Background Edge Function log polling progress, keyed by
 * `edgeLogPollKey({ appId, projectId, organizationSlug })`. Lives in an atom
 * so the preview console does not receive the same logs again when the
 * preview panel remounts.
 */
export const edgeLogPollCursorsAtom = atom<Record<string, EdgeLogPollCursor>>(
  {},
);

// The polling preference is global. Dismiss its explanatory hint throughout
// this renderer session, including after the console or selected app changes.
export const supabaseEdgeLogPollingHintDismissedAtom = atom(false);

/**
 * Apps whose legacy-Supabase-key banner the user has dismissed, by app id.
 *
 * Deliberately in-memory rather than in settings: dismissing is "not now", not
 * "never" — the app keeps working right up until Supabase disables legacy keys,
 * so the warning comes back next launch. Keyed per app because the banner is
 * about one app's generated client, and dismissing it for one app says nothing
 * about another.
 */
export const dismissedLegacySupabaseKeyAppIdsAtom = atom<ReadonlySet<number>>(
  new Set<number>(),
);

// Dismissal is per app and lasts for this renderer session. Reconnection remains
// available outside chat, and restarting Dyad shows the reminder again.
export const dismissedSupabaseReconnectionAppIdsAtom = atom<
  ReadonlySet<number>
>(new Set<number>());

export const removeSupabaseReconnectionDismissalsAtom = atom(
  null,
  (get, set, appIds: readonly number[]) => {
    const current = get(dismissedSupabaseReconnectionAppIdsAtom);
    const remaining = new Set(current);
    for (const appId of appIds) remaining.delete(appId);
    if (remaining.size !== current.size) {
      set(dismissedSupabaseReconnectionAppIdsAtom, remaining);
    }
  },
);
