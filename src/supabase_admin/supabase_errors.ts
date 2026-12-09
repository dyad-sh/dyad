import { DyadError, DyadErrorKind } from "@/errors/dyad_error";

/**
 * Refresh statuses that mean the stored grant is unusable and only a new
 * OAuth sign-in can recover. The refresh proxy answers 404 ("No such refresh
 * token found") for a revoked or unknown refresh token.
 */
export function isSupabaseRefreshRejected(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404;
}

/** Fixed status-specific guidance, separate from untrusted OAuth response text. */
export class SupabaseTokenRefreshError extends DyadError {
  readonly recoverySuggestion: string;
  readonly userMessage: string;

  constructor(status: number) {
    const authRejected = isSupabaseRefreshRejected(status);
    const recoverySuggestion = authRejected
      ? "Go to Settings to disconnect Supabase and then reconnect."
      : status === 429
        ? "Supabase is receiving too many requests. Wait a moment, then try again."
        : "Try again in a moment.";
    const guidance =
      authRejected || status === 429
        ? recoverySuggestion
        : `Supabase couldn't refresh your connection. ${recoverySuggestion}`;
    super(
      `Supabase token refresh failed (HTTP ${status}). ${guidance}`,
      authRejected
        ? DyadErrorKind.Auth
        : status === 429
          ? DyadErrorKind.RateLimited
          : DyadErrorKind.External,
    );
    this.recoverySuggestion = recoverySuggestion;
    this.userMessage = `Supabase token refresh failed. ${guidance}`;
  }
}
