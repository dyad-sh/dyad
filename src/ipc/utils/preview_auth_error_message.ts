import { SupabaseManagementAPIError } from "@dyad-sh/supabase-management-js";
import {
  PREVIEW_AUTH_MESSAGE_MAX_LENGTH,
  type PreviewAuthStatus,
} from "@/app_run/state";
import { isDyadError } from "@/errors/dyad_error";
import { readSettings } from "@/main/settings";
import { SupabaseTokenRefreshError } from "@/supabase_admin/supabase_errors";
import { RateLimitError } from "./retryWithRateLimit";

type PreviewAuthProvider = PreviewAuthStatus["provider"];

const REGISTRATION_FAILED: Record<PreviewAuthProvider, string> = {
  neon: "Neon could not register this app's preview address",
  supabase: "Supabase could not register this app's preview redirect URLs",
};

const FALLBACK_GUIDANCE: Record<PreviewAuthProvider, string> = {
  neon: "OAuth sign-in and authentication redirects may not work. Restart and retry.",
  supabase:
    "Authentication redirects may not work. Check your Supabase connection, then restart and retry.",
};

const REDACTED = "[redacted]";

/**
 * The renderer warning for a failed preview registration.
 *
 * Built only from text whose source is known: Dyad's own error copy, the HTTP
 * status, and the `message` field of the provider's error response. Any other
 * failure (a network error, an unexpected exception) gets fixed guidance; its
 * full text is in the main-process log.
 */
export function previewAuthErrorMessage(
  provider: PreviewAuthProvider,
  error: unknown,
): string {
  const detail = providerErrorDetail(provider, error);
  const message =
    detail === null
      ? `${REGISTRATION_FAILED[provider]}. ${FALLBACK_GUIDANCE[provider]}`
      : `${REGISTRATION_FAILED[provider]}: ${withoutStoredProviderTokens(detail)}`;
  return message.length > PREVIEW_AUTH_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, PREVIEW_AUTH_MESSAGE_MAX_LENGTH - 1)}…`
    : message;
}

/**
 * The shown text of a failure from a known source, or null for any other.
 * On the registration paths every `DyadError` is Dyad's copy, built at most
 * from HTTP status codes, OAuth error codes and the provider's `message`
 * field.
 */
function providerErrorDetail(
  provider: PreviewAuthProvider,
  error: unknown,
): string | null {
  // Its `message` also carries the HTTP status, for the log.
  if (error instanceof SupabaseTokenRefreshError) return error.userMessage;
  if (isDyadError(error)) return error.message;
  // Dyad's `createResponseError`:
  // `Failed to <action>: <status text> (<status>): <provider message>`.
  if (error instanceof SupabaseManagementAPIError) return error.message;
  // `Rate limited (429): <status text>`, once retries ran out.
  if (error instanceof RateLimitError) return error.message;
  // An HTTP failure from the Neon API client (axios). Only the Neon path calls
  // that client; on the Supabase path a response-shaped error has an unknown
  // source, so its `data.message` is not shown.
  if (provider !== "neon") return null;
  const response = (
    error as {
      response?: { status?: unknown; data?: { message?: unknown } | null };
    } | null
  )?.response;
  if (typeof response?.status !== "number") return null;
  const message = response.data?.message;
  return typeof message === "string" && message.trim()
    ? `${message.trim()} (HTTP ${response.status})`
    : `HTTP ${response.status}`;
}

/**
 * Removes every stored Supabase and Neon token by exact value. The requests
 * behind these messages carry no secret but their bearer token, and neither
 * provider echoes it, so this guards against a provider starting to. A token
 * replaced while its request was in flight is no longer stored, and is not
 * removed.
 */
function withoutStoredProviderTokens(text: string): string {
  const { supabase, neon } = readSettings();
  const secrets = [
    supabase?.accessToken,
    supabase?.refreshToken,
    ...Object.values(supabase?.organizations ?? {}).flatMap((organization) => [
      organization.accessToken,
      organization.refreshToken,
    ]),
    neon?.accessToken,
    neon?.refreshToken,
  ];
  let redacted = text;
  for (const secret of secrets) {
    // An empty value would insert the marker between every character.
    if (secret?.value) redacted = redacted.split(secret.value).join(REDACTED);
  }
  return redacted;
}
