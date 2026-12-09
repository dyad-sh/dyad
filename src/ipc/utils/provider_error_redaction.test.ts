import { describe, expect, it } from "vitest";
import { redactProviderErrorMessage } from "./provider_error_redaction";

const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlLXZhbHVl";

describe("redactProviderErrorMessage", () => {
  it.each([
    [
      "authorization header",
      "request headers: Authorization: Bearer abc123.def456",
      "request headers: Authorization: [redacted]",
    ],
    [
      "proxy authorization header",
      "Proxy-Authorization: Basic dXNlcjpwYXNz",
      "Proxy-Authorization: [redacted]",
    ],
    [
      "cookie header",
      "Cookie: sb-access-token=abc123; theme=dark",
      "Cookie: [redacted]",
    ],
    ["api key header", "x-api-key: abc123", "x-api-key: [redacted]"],
    [
      "bearer token in prose",
      "sent with Bearer abc123.def456 and was rejected",
      "sent with Bearer [redacted] and was rejected",
    ],
    [
      "quoted JSON keys",
      '{"access_token":"tok-1","refresh_token": "tok-2","message":"Unauthorized"}',
      '{"access_token":"[redacted]","refresh_token": "[redacted]","message":"Unauthorized"}',
    ],
    [
      "JSON authorization value",
      '{"authorization":"Bearer abc123"}',
      '{"authorization":"[redacted]"}',
    ],
    [
      "escaped quotes in a JSON value",
      String.raw`{"client_secret":"a\"b"} rest`,
      '{"client_secret":"[redacted]"} rest',
    ],
    [
      "unquoted assignments",
      "api_key=abc123 apiKey=def456 password='hunter 2' ok",
      "api_key=[redacted] apiKey=[redacted] password='[redacted]' ok",
    ],
    [
      "secret query parameters",
      "https://example.com/cb?code=oauth-code&state=xyz&access_token=tok-1#frag",
      "https://example.com/cb?code=[redacted]&state=xyz&access_token=[redacted]",
    ],
    [
      "bare JWT",
      `invalid key ${JWT} supplied`,
      "invalid key [redacted] supplied",
    ],
    [
      "Supabase access token and secret key",
      "token sbp_0123456789abcdef and sb_secret_0123456789abcdef",
      "token [redacted] and [redacted]",
    ],
    [
      "connection string credentials",
      "could not connect to postgresql://neondb_owner:npg_secret@ep-cool-1.neon.tech/neondb",
      "could not connect to postgresql://[redacted]@ep-cool-1.neon.tech/neondb",
    ],
    [
      "URL user info",
      "fetch https://user:pass@example.com/path failed",
      "fetch https://[redacted]@example.com/path failed",
    ],
  ])("redacts %s", (_case, input, expected) => {
    expect(redactProviderErrorMessage(input)).toBe(expected);
  });

  it.each([
    "Failed to update Auth redirect URLs: Bad Request (400): Redirect URL http://app-42.localhost:32100/** is not allowed",
    "Request failed with status code 422 domain is not allowed",
    "Invalid token: it has expired. Reconnect Supabase.",
    "status_code=400 error_code=invalid_redirect token_type=bearer",
    "Bearer authentication required",
    "See https://supabase.com/docs/guides/auth/redirect-urls for details",
    "getaddrinfo ENOTFOUND api.supabase.com",
    "User owner@example.com lacks access to project abcdefghijklmnop",
  ])("keeps actionable text unchanged: %s", (input) => {
    expect(redactProviderErrorMessage(input)).toBe(input);
  });

  it("bounds untrusted input before sanitizing it", () => {
    expect(redactProviderErrorMessage("a.".repeat(10_000)).length).toBe(4000);
  });
});
