// This module is safe to import in both the main and renderer processes.
// Keep renderer-consumed defaults here free of runtime side effects.
export const DEFAULT_ENABLE_TESTING_FOR_NEW_APPS = false;
export const DEFAULT_ENABLE_PREVIEW_COOKIE_ISOLATION = true;
export const DEFAULT_ENABLE_NEON_BRANCH_PROTECTION = true;
// Off until enabled. Kept out of DEFAULT_SETTINGS so a later default flip
// reaches users who never changed it.
export const DEFAULT_ENABLE_SUGGESTED_PROMPTS = false;

export const DEFAULT_SHOW_SYSTEM_RESOURCE_USAGE = true;

export const DEFAULT_MAX_CONCURRENT_TEST_RUNS = 2;

// Background Supabase Edge Function log polling. Off by default, including for
// users who never saved a preference: the agent fetches logs on demand.
// Polling is expensive. A query for the most recent logs, which every poll
// makes, was measured at ~80-120 MB of Supabase log quota, versus ~4-9 MB for
// a window an hour in the past. At one poll every EDGE_LOGS_POLL_INTERVAL_MS
// that is tens of GB per hour, most of a 100 GB quota, and the log cache does
// not reduce it. Keep this off and keep the quota warning beside the toggle.
export const DEFAULT_AUTO_FETCH_SUPABASE_EDGE_FUNCTION_LOGS = false;
