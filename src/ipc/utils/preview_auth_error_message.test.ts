import { SupabaseManagementAPIError } from "@dyad-sh/supabase-management-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_AUTH_MESSAGE_MAX_LENGTH } from "@/app_run/state";
import { PreviewAuthStatusSchema } from "@/app_run/transport";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { SupabaseTokenRefreshError } from "@/supabase_admin/supabase_errors";
import { RateLimitError } from "./retryWithRateLimit";

const { readSettingsMock } = vi.hoisted(() => ({
  readSettingsMock: vi.fn<() => Record<string, unknown>>(() => ({})),
}));

vi.mock("@/main/settings", () => ({
  readSettings: () => readSettingsMock(),
}));

import { previewAuthErrorMessage } from "./preview_auth_error_message";

const SUPABASE = "Supabase could not register this app's preview redirect URLs";
const NEON = "Neon could not register this app's preview address";

function supabaseApiError(message: string, status = 400) {
  return new SupabaseManagementAPIError(
    message,
    new Response(null, { status }),
  );
}

function neonHttpError(status: number, data?: unknown) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });
}

describe("previewAuthErrorMessage", () => {
  beforeEach(() => {
    readSettingsMock.mockReset();
    readSettingsMock.mockReturnValue({});
  });

  it("shows the Supabase API's status and message", () => {
    expect(
      previewAuthErrorMessage(
        "supabase",
        supabaseApiError(
          "Failed to register Auth redirect URLs: Bad Request (400): uri_allow_list is too long",
        ),
      ),
    ).toBe(
      `${SUPABASE}: Failed to register Auth redirect URLs: Bad Request (400): uri_allow_list is too long`,
    );
  });

  it("shows the fixed guidance of a Supabase token refresh failure", () => {
    expect(
      previewAuthErrorMessage("supabase", new SupabaseTokenRefreshError(404)),
    ).toBe(
      `${SUPABASE}: Supabase token refresh failed. Go to Settings to disconnect Supabase and then reconnect.`,
    );
  });

  it("shows Dyad's own error copy", () => {
    expect(
      previewAuthErrorMessage(
        "neon",
        new DyadError(
          "Neon token refresh failed (HTTP 500). Please try again.",
          DyadErrorKind.External,
        ),
      ),
    ).toBe(`${NEON}: Neon token refresh failed (HTTP 500). Please try again.`);
  });

  it("shows a rate limit that outlasted the retries", () => {
    expect(
      previewAuthErrorMessage(
        "supabase",
        new RateLimitError(
          "Rate limited (429): Too Many Requests",
          new Response(null, { status: 429 }),
        ),
      ),
    ).toBe(`${SUPABASE}: Rate limited (429): Too Many Requests`);
  });

  it.each([
    [
      neonHttpError(422, { message: "domain is not allowed" }),
      `${NEON}: domain is not allowed (HTTP 422)`,
    ],
    [neonHttpError(503, { code: "UNAVAILABLE" }), `${NEON}: HTTP 503`],
    [neonHttpError(502, "<html>Bad gateway</html>"), `${NEON}: HTTP 502`],
    [neonHttpError(500, null), `${NEON}: HTTP 500`],
    [neonHttpError(500, { message: "   " }), `${NEON}: HTTP 500`],
  ])(
    "shows only the status and message field of a Neon API failure (%#)",
    (error, expected) => {
      expect(previewAuthErrorMessage("neon", error)).toBe(expected);
    },
  );

  it("shows fixed guidance for a response-shaped error on the Supabase path", () => {
    expect(
      previewAuthErrorMessage(
        "supabase",
        neonHttpError(500, { message: "postgres://dbuser:pa55@db.internal/x" }),
      ),
    ).toBe(
      `${SUPABASE}. Authentication redirects may not work. Check your Supabase connection, then restart and retry.`,
    );
  });

  it.each([
    ["an unexpected error", new Error("postgres://dbuser:pa55@db.internal/x")],
    [
      "a network failure",
      Object.assign(new TypeError("fetch failed"), {
        cause: new Error("connect ECONNREFUSED 10.0.0.5:443"),
      }),
    ],
    ["a string", "Bearer abc123"],
    ["null", null],
  ])("shows fixed guidance for %s", (_name, error) => {
    expect(previewAuthErrorMessage("supabase", error)).toBe(
      `${SUPABASE}. Authentication redirects may not work. Check your Supabase connection, then restart and retry.`,
    );
    expect(previewAuthErrorMessage("neon", error)).toBe(
      `${NEON}. OAuth sign-in and authentication redirects may not work. Restart and retry.`,
    );
  });

  it("removes every stored Supabase and Neon token", () => {
    readSettingsMock.mockReturnValue({
      supabase: {
        accessToken: { value: "legacy-access" },
        refreshToken: { value: "legacy-refresh" },
        organizations: {
          acme: {
            accessToken: { value: "org-access" },
            refreshToken: { value: "org-refresh" },
            expiresIn: 3600,
            tokenTimestamp: 0,
          },
        },
      },
      neon: {
        accessToken: { value: "neon-access" },
        refreshToken: { value: "neon-refresh" },
      },
    });

    const message = previewAuthErrorMessage(
      "supabase",
      supabaseApiError(
        "Failed to register Auth redirect URLs: Bad Request (400): echoed legacy-access legacy-refresh org-access org-refresh neon-access neon-refresh",
      ),
    );

    expect(message).toBe(
      `${SUPABASE}: Failed to register Auth redirect URLs: Bad Request (400): echoed [redacted] [redacted] [redacted] [redacted] [redacted] [redacted]`,
    );
  });

  it("ignores an empty stored token", () => {
    readSettingsMock.mockReturnValue({
      neon: { accessToken: { value: "" } },
    });

    expect(
      previewAuthErrorMessage(
        "neon",
        neonHttpError(409, { message: "conflict" }),
      ),
    ).toBe(`${NEON}: conflict (HTTP 409)`);
  });

  it("bounds a long provider message to the preview status limit", () => {
    const previewAuth = {
      provider: "supabase" as const,
      state: "error" as const,
      message: previewAuthErrorMessage(
        "supabase",
        supabaseApiError(`Failed: ${"word ".repeat(1000)}`),
      ),
    };

    expect(previewAuth.message).toHaveLength(PREVIEW_AUTH_MESSAGE_MAX_LENGTH);
    expect(previewAuth.message.endsWith("…")).toBe(true);
    expect(PreviewAuthStatusSchema.safeParse(previewAuth).success).toBe(true);
  });
});
