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
    ["api-key header", "api-key: abcdef", "api-key: [redacted]"],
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
      "unquoted colon fields with credential values",
      "api_key: abc123 refresh_token:def456 ok",
      "api_key: [redacted] refresh_token:[redacted] ok",
    ],
    [
      "quoted JSON value without its closing quote",
      '{"access_token":"secret-token-123',
      '{"access_token":"[redacted]"',
    ],
    [
      "quoted value whose closing quote is on a later line",
      "password='hunter 2\nnext line",
      "password='[redacted]'\nnext line",
    ],
    [
      // The digit check that keeps prose applies only when nothing is quoted.
      "quoted colon field values without a digit",
      `password: 'correct-horse-battery-staple' secret: "open sesame" ok`,
      `password: '[redacted]' secret: "[redacted]" ok`,
    ],
    [
      // `token: password=` is kept as prose, so its value must be scanned
      // again for the assignment it begins.
      "a quoted assignment inside a prose colon field",
      "Invalid token: password='secret123'",
      "Invalid token: password='[redacted]'",
    ],
    [
      "assignments inside prose colon fields without a digit",
      `Invalid token: password=hunter key: secret="open sesame" ok`,
      `Invalid token: password=[redacted] key: secret="[redacted]" ok`,
    ],
    [
      "secret query parameters",
      "https://example.com/cb?code=oauth-code&state=xyz&access_token=tok-1#frag",
      "https://example.com/cb?code=[redacted]&state=xyz&access_token=[redacted]",
    ],
    [
      "a query parameter password holding a comma",
      "could not connect to postgresql://example.com/db?password=firstpart,secondpart",
      "could not connect to postgresql://example.com/db?password=[redacted]",
    ],
    [
      "query parameter values holding a semicolon and an apostrophe",
      "https://example.com/cb?code=first;second&state=xyz&access_token=a'b,c&next=1",
      "https://example.com/cb?code=[redacted]&state=xyz&access_token=[redacted]&next=1",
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
    [
      "a connection string password holding an apostrophe",
      "postgresql://dbuser:secret'password@example.com/db",
      "postgresql://[redacted]@example.com/db",
    ],
    [
      "a connection string password holding a raw @",
      "postgresql://dbuser:p@ss@example.com/db",
      "postgresql://[redacted]@example.com/db",
    ],
    [
      "a connection string password holding value delimiters",
      "postgresql://dbuser:a,b;c&d@example.com/db",
      "postgresql://[redacted]@example.com/db",
    ],
    [
      // The secret assignment would otherwise consume the userinfo's `@`.
      "a connection string password holding a secret assignment",
      "postgresql://dbuser:private&token=123@example.com/db",
      "postgresql://[redacted]@example.com/db",
    ],
    [
      "a connection string password holding a secret field",
      "postgresql://dbuser:private,secret:abc1@example.com/db",
      "postgresql://[redacted]@example.com/db",
    ],
  ])("redacts %s", (_case, input, expected) => {
    expect(redactProviderErrorMessage(input)).toBe(expected);
  });

  it.each([
    "Failed to update Auth redirect URLs: Bad Request (400): Redirect URL http://app-42.localhost:32100/** is not allowed",
    "Request failed with status code 422 domain is not allowed",
    "Invalid token: it has expired. Reconnect Supabase.",
    "Invalid token: expired.",
    "Invalid Refresh Token: Refresh Token Not Found",
    "status_code=400 error_code=invalid_redirect token_type=bearer",
    "Bearer authentication required",
    "See https://supabase.com/docs/guides/auth/redirect-urls for details",
    "https://example.com/cb?state=a,b;c&error_code=invalid_request&error=access_denied",
    "getaddrinfo ENOTFOUND api.supabase.com",
    "User owner@example.com lacks access to project abcdefghijklmnop",
    '{"redirect_to":"https://example.com","email":"owner@example.com"}',
  ])("keeps actionable text unchanged: %s", (input) => {
    expect(redactProviderErrorMessage(input)).toBe(input);
  });

  it("bounds untrusted input before sanitizing it", () => {
    expect(redactProviderErrorMessage("word ".repeat(10_000)).length).toBe(
      4000,
    );
  });

  it("drops an unbroken run the input bound cuts through", () => {
    // No pattern can tell whether the prefix of an unbroken run is a secret.
    expect(redactProviderErrorMessage("a.".repeat(10_000))).toBe("");
  });

  /** Text that ends `length` characters in, so what follows meets the cut. */
  const paddingOf = (length: number) => `${"x".repeat(length - 1)} `;

  it("redacts a quoted credential the input bound cuts through", () => {
    // The cut keeps `{"access_token":"sss`, three characters of the value.
    const padding = paddingOf(3980);
    const result = redactProviderErrorMessage(
      `${padding}{"access_token":"${"s".repeat(100)}"}`,
    );
    expect(result).toBe(`${padding}{"access_token":"[redacted]"`);
  });

  it("drops a URL credential the input bound cuts through", () => {
    // The cut keeps `postgresql://neondb_owner:npg_sec`, before its `@`.
    const padding = paddingOf(3967);
    const result = redactProviderErrorMessage(
      `${padding}postgresql://neondb_owner:npg_secret@ep-cool-1.neon.tech/neondb`,
    );
    expect(result).toBe(padding);
  });

  it.each([",", ";", "&", "'"])(
    "drops a URL credential the input bound cuts after a %s in its password",
    (delimiter) => {
      // The cut falls in `secondpart`, so the walk back to a value delimiter
      // stops inside the password, right after `firstpart`.
      const padding = paddingOf(3960);
      const result = redactProviderErrorMessage(
        `${padding}postgresql://dbuser:firstpart${delimiter}secondpart1234567890@example.com/db`,
      );
      expect(result).toBe(padding);
    },
  );

  it.each([",", ";", "'"])(
    "redacts a query credential the input bound cuts after a %s in its value",
    (delimiter) => {
      // The cut falls in `secondpart`, so the walk back to a value delimiter
      // keeps `?password=firstpart` and the delimiter after it.
      const padding = paddingOf(3950);
      const result = redactProviderErrorMessage(
        `${padding}postgresql://example.com/db?password=firstpart${delimiter}secondpart1234567890`,
      );
      expect(result).toBe(
        `${padding}postgresql://example.com/db?password=[redacted]`,
      );
    },
  );

  it("drops a URL credential the input bound cuts at a delimiter in its password", () => {
    // The character at the cut is the `,`, so nothing is walked back.
    const padding = paddingOf(3971);
    const result = redactProviderErrorMessage(
      `${padding}postgresql://dbuser:firstpart,secondpart@example.com/db`,
    );
    expect(result).toBe(padding);
  });

  it("keeps a URL whose authority ends before the input bound", () => {
    // The cut falls in the path, after the host the user needs to see.
    const padding = paddingOf(3970);
    const result = redactProviderErrorMessage(
      `${padding}https://example.com/callback,${"s".repeat(100)}`,
    );
    expect(result).toBe(`${padding}https://example.com/callback,`);
  });

  it.each([
    ["a JSON string", '{"redirect_to":"https://example.com","details":"'],
    ["angle brackets", "<https://example.com>;"],
  ])(
    "keeps a pathless URL in %s whose authority ends before the input bound",
    (_case, head) => {
      // The cut falls in the run after `head`; the URL's authority ends at
      // its closing `"` or `>`, before the cut.
      const padding = paddingOf(3940);
      const result = redactProviderErrorMessage(
        `${padding}${head}${"s".repeat(100)}`,
      );
      expect(result).toBe(`${padding}${head}`);
    },
  );
});
