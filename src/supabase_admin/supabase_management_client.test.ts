import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SupabaseManagementAPIError } from "@dyad-sh/supabase-management-js";
import {
  classifyManagementApiError,
  createSupabaseProject,
  getProjectApiKeys,
  getSupabaseClient,
  getSupabaseProjectLogs,
  listSupabaseOrganizations,
  refreshSupabaseToken,
  executeSupabaseSql,
} from "./supabase_management_client";
import { hasSupabaseCredentialsForOrganization } from "../lib/schemas";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { readSettings, writeSettings } from "@/main/settings";
import { SUPABASE_PROJECT_CREATED_BUT_UNLINKED } from "@/ipc/types/supabase";
import { SupabaseTokenRefreshError } from "./supabase_errors";

vi.mock(
  "@/supabase_admin/supabase_self_hosted_store",
  () => import("@/testing/supabase_self_hosted_store_cloud_only"),
);

vi.mock("@/main/settings", () => ({
  readSettings: vi.fn(() => ({})),
  writeSettings: vi.fn(),
}));

describe("executeSupabaseSql", () => {
  beforeEach(() => {
    vi.mocked(readSettings).mockReturnValue({
      supabase: {
        accessToken: { value: "management-token" },
        expiresIn: 3600,
        tokenTimestamp: Date.now(),
      },
    } as ReturnType<typeof readSettings>);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])(
    "returns SQL results with a signal: %s",
    async (withSignal) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response('[{"id":1}]', { status: 201 })),
      );
      expect(
        await executeSupabaseSql({
          supabaseProjectId: "project",
          organizationSlug: null,
          query: "SELECT 1",
          signal: withSignal ? new AbortController().signal : undefined,
        }),
      ).toBe('[{"id":1}]');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        "https://api.supabase.com/v1/projects/project/database/query",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ query: "SELECT 1" }),
        }),
      );
    },
  );

  it.each([false, true])(
    "classifies SQL errors consistently with a signal: %s",
    async (withSignal) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response('{"message":"Invalid SQL"}', {
            status: 400,
            statusText: "Bad Request",
          }),
        ),
      );
      const query = executeSupabaseSql({
        supabaseProjectId: "project",
        organizationSlug: null,
        query: "INVALID SQL",
        signal: withSignal ? new AbortController().signal : undefined,
      });
      await expect(query).rejects.toBeInstanceOf(SupabaseManagementAPIError);
      await expect(query).rejects.toMatchObject({
        response: { status: 400 },
        message: expect.stringContaining("Bad Request (400)"),
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("forwards cancellation to the management request and stops a hanging query", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let forwardedSignal: AbortSignal | null | undefined;
    let rejectFetch!: (reason: unknown) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input, init) =>
          new Promise((_, reject) => {
            forwardedSignal = init?.signal;
            rejectFetch = reject;
            forwardedSignal?.addEventListener(
              "abort",
              () => reject(forwardedSignal?.reason),
              { once: true },
            );
            started();
          }),
      ),
    );
    const query = executeSupabaseSql({
      supabaseProjectId: "project",
      organizationSlug: null,
      query: "SELECT 1",
      signal: controller.signal,
    });
    const rejected = expect(query).rejects.toMatchObject({
      name: "AbortError",
    });
    await ready;
    try {
      expect(forwardedSignal).toBe(controller.signal);
    } finally {
      controller.abort();
      // Settle even if a regression stops forwarding the signal.
      rejectFetch(controller.signal.reason);
      await query.catch(() => undefined);
    }
    await rejected;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("hasSupabaseCredentialsForOrganization", () => {
  const settings = {
    supabase: {
      accessToken: { value: "legacy" },
      organizations: {
        connected: {
          accessToken: { value: "organization-token" },
          refreshToken: { value: "organization-refresh-token" },
          expiresIn: 3600,
          tokenTimestamp: 1,
        },
      },
    },
  } as const;

  it("uses the linked organization token when a slug is present", () => {
    expect(hasSupabaseCredentialsForOrganization(settings, "connected")).toBe(
      true,
    );
    expect(hasSupabaseCredentialsForOrganization(settings, "missing")).toBe(
      false,
    );
  });

  it("uses legacy credentials only for an unscoped app", () => {
    expect(hasSupabaseCredentialsForOrganization(settings, null)).toBe(true);
  });

  it("treats credentials that require reconnection as unavailable", () => {
    expect(
      hasSupabaseCredentialsForOrganization(
        {
          supabase: {
            ...settings.supabase,
            reconnectRequired: true,
            organizations: {
              connected: {
                ...settings.supabase.organizations.connected,
                reconnectRequired: true,
              },
            },
          },
        },
        "connected",
      ),
    ).toBe(false);
    expect(
      hasSupabaseCredentialsForOrganization(
        { supabase: { ...settings.supabase, reconnectRequired: true } },
        null,
      ),
    ).toBe(false);
  });
});

describe("listSupabaseOrganizations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries a transient 401 from a newly issued OAuth token", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response('{"message":"Unauthorized"}', {
          status: 401,
          statusText: "Unauthorized",
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: "org-1", slug: "example" }]), {
          status: 200,
        }),
      );

    const resultPromise = listSupabaseOrganizations("new-token");
    await vi.runAllTimersAsync();

    await expect(resultPromise).resolves.toEqual([
      { id: "org-1", slug: "example" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry other authorization failures", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response('{"message":"Forbidden"}', {
        status: 403,
        statusText: "Forbidden",
      }),
    );

    await expect(listSupabaseOrganizations("invalid-token")).rejects.toThrow(
      "Failed to fetch organizations: Forbidden",
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("refreshSupabaseToken", () => {
  beforeEach(() => vi.mocked(writeSettings).mockClear());
  afterEach(() => vi.unstubAllGlobals());

  it.each(
    [null, "org-1"].flatMap((organizationSlug) =>
      [400, 401, 403, 404, 429, 500, 503].map((status) => ({
        organizationSlug,
        status,
      })),
    ),
  )(
    "classifies refresh HTTP $status for $organizationSlug with safe recovery guidance",
    async ({ organizationSlug, status }) => {
      const credentials = {
        accessToken: { value: "expired-access-token" },
        refreshToken: { value: "private-refresh-token" },
        expiresIn: 1,
        tokenTimestamp: 0,
      };
      vi.mocked(readSettings).mockReturnValue({
        supabase: organizationSlug
          ? { organizations: { [organizationSlug]: credentials } }
          : credentials,
      } as ReturnType<typeof readSettings>);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response("private response body", {
            status,
            statusText: "private response status",
          }),
        ),
      );

      const error = await getSupabaseClient({ organizationSlug }).catch(
        (error) => error,
      );
      expect(error).toBeInstanceOf(SupabaseTokenRefreshError);
      expect(error.message).toContain(`HTTP ${status}`);
      if ([400, 401, 403, 404].includes(status)) {
        expect(error.kind).toBe(DyadErrorKind.Auth);
        expect(error.userMessage).toContain(
          "Go to Settings to disconnect Supabase and then reconnect",
        );
        expect(writeSettings).toHaveBeenCalledWith(
          organizationSlug
            ? {
                supabase: {
                  organizations: {
                    [organizationSlug]: {
                      ...credentials,
                      reconnectRequired: true,
                    },
                  },
                },
              }
            : {
                supabase: { ...credentials, reconnectRequired: true },
              },
        );
      } else {
        expect(error.kind).toBe(
          status === 429 ? DyadErrorKind.RateLimited : DyadErrorKind.External,
        );
        expect(error.userMessage).toMatch(/try again/i);
        expect(error.userMessage).not.toMatch(/disconnect|reconnect/);
        expect(writeSettings).not.toHaveBeenCalled();
      }
      expect(JSON.stringify(error)).not.toMatch(/private|expired-access-token/);
      expect(error.message).not.toContain("private");
      expect(error.userMessage).not.toContain("HTTP");
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("shares one refresh request across concurrent callers", async () => {
    vi.mocked(readSettings).mockReturnValue({
      supabase: {
        refreshToken: { value: "rotating-refresh-token" },
        expiresIn: 1,
        tokenTimestamp: 0,
      },
    } as ReturnType<typeof readSettings>);
    let release: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      ),
    );

    const first = refreshSupabaseToken();
    const second = refreshSupabaseToken();
    expect(second).toBe(first);
    expect(fetch).toHaveBeenCalledOnce();

    release(
      new Response(
        JSON.stringify({
          accessToken: "access",
          refreshToken: "rotated",
          expiresIn: 3600,
        }),
        { status: 200 },
      ),
    );
    await expect(Promise.all([first, second])).resolves.toEqual([
      undefined,
      undefined,
    ]);
  });

  // OAuth sign-in can save new credentials while a refresh of the old ones is
  // in flight. The old request's result must not touch the new credentials.
  it.each(
    [null, "org-1"].flatMap((organizationSlug) =>
      [
        { status: 404, outcome: "rejected" },
        { status: 200, outcome: "succeeded" },
      ].map((response) => ({ organizationSlug, ...response })),
    ),
  )(
    "leaves credentials saved mid-refresh alone when the refresh for $organizationSlug $outcome",
    async ({ organizationSlug, status }) => {
      const stale = {
        accessToken: { value: "stale-access-token" },
        refreshToken: { value: "stale-refresh-token" },
        expiresIn: 1,
        tokenTimestamp: 0,
      };
      const signedIn = {
        accessToken: { value: "new-access-token" },
        refreshToken: { value: "new-refresh-token" },
        expiresIn: 3600,
        tokenTimestamp: Math.floor(Date.now() / 1000),
      };
      const settingsWith = (credentials: typeof stale) =>
        ({
          supabase: organizationSlug
            ? { organizations: { [organizationSlug]: credentials } }
            : credentials,
        }) as ReturnType<typeof readSettings>;
      let current = settingsWith(stale);
      vi.mocked(readSettings).mockImplementation(() => current);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          current = settingsWith(signedIn);
          return new Response(
            JSON.stringify({
              accessToken: "refreshed-access-token",
              refreshToken: "refreshed-refresh-token",
              expiresIn: 3600,
            }),
            { status },
          );
        }),
      );

      const result = await getSupabaseClient({ organizationSlug }).then(
        () => "resolved",
        (error) => error,
      );

      expect(fetch).toHaveBeenCalledOnce();
      expect(writeSettings).not.toHaveBeenCalled();
      if (status === 200) {
        expect(result).toBe("resolved");
      } else {
        expect(result).toBeInstanceOf(SupabaseTokenRefreshError);
      }
    },
  );
});

describe("getProjectApiKeys", () => {
  beforeEach(() => {
    vi.mocked(readSettings).mockReturnValue({
      supabase: {
        organizations: {
          "org-1": {
            accessToken: { value: "org-token" },
            expiresIn: 3600,
            tokenTimestamp: Math.floor(Date.now() / 1000),
          },
        },
      },
    } as unknown as ReturnType<typeof readSettings>);
  });

  afterEach(() => vi.unstubAllGlobals());

  // Supabase redacts secret key VALUES unless the request asks to reveal them,
  // so an admin caller that forgets the flag can only ever use the legacy JWT.
  it("reveals secret key values only when asked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("[]", { status: 200 })),
    );

    await getProjectApiKeys({
      projectId: "proj-1",
      organizationSlug: "org-1",
      reveal: true,
    });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://api.supabase.com/v1/projects/proj-1/api-keys?reveal=true",
    );

    await getProjectApiKeys({ projectId: "proj-1", organizationSlug: "org-1" });
    expect(vi.mocked(fetch).mock.calls[1][0]).toBe(
      "https://api.supabase.com/v1/projects/proj-1/api-keys",
    );
  });

  // This response decides which key the app authenticates with. A 200 carrying
  // something other than an array would otherwise surface as an unclassified
  // TypeError from `keys.find` — and inside detectLegacyAppKey, which swallows
  // failures, it would silently suppress the legacy-key warning entirely.
  it("rejects a 200 whose body isn't a list of keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: "something went wrong" }), {
            status: 200,
          }),
      ),
    );

    const error = await getProjectApiKeys({
      projectId: "proj-1",
      organizationSlug: "org-1",
    }).catch((thrown) => thrown);

    expect(isDyadError(error)).toBe(true);
    expect((error as DyadError).kind).toBe(DyadErrorKind.External);
  });

  // Without `reveal`, Supabase lists secret keys but withholds their values.
  // That is the common path (client generation, legacy-key detection), so
  // rejecting it would fail key loading for a perfectly valid response and
  // silently suppress the migration warning.
  it.each([
    ["null", null],
    ["omitted", undefined],
  ])(
    "accepts a secret entry whose value is redacted (%s)",
    async (_l, value) => {
      const secret: Record<string, unknown> = {
        name: "default",
        type: "secret",
      };
      if (value !== undefined) {
        secret.api_key = value;
      }
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(
              JSON.stringify([
                {
                  name: "anon",
                  type: "publishable",
                  api_key: "sb_publishable_a",
                },
                secret,
              ]),
              { status: 200 },
            ),
        ),
      );

      const keys = await getProjectApiKeys({
        projectId: "proj-1",
        organizationSlug: "org-1",
      });

      expect(keys).toHaveLength(2);
      expect(keys[0].api_key).toBe("sb_publishable_a");
    },
  );

  // Supabase may add key types; an unknown one must not fail the whole request,
  // because the keys around it are still what the app authenticates with.
  it("passes through keys carrying an unfamiliar type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              { name: "default", type: "something-new", api_key: "sb_x" },
            ]),
            { status: 200 },
          ),
      ),
    );

    await expect(
      getProjectApiKeys({ projectId: "proj-1", organizationSlug: "org-1" }),
    ).resolves.toEqual([
      { name: "default", type: "something-new", api_key: "sb_x" },
    ]);
  });
});

describe("getSupabaseProjectLogs", () => {
  beforeEach(() => {
    vi.mocked(readSettings).mockReturnValue({
      supabase: {
        organizations: {
          "org-1": {
            accessToken: { value: "org-token" },
            expiresIn: 3600,
            tokenTimestamp: Math.floor(Date.now() / 1000),
          },
        },
      },
    } as unknown as ReturnType<typeof readSettings>);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("queries and maps the unified ClickHouse logs endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              result: [
                {
                  id: "log-1",
                  timestamp: "2026-08-22T00:01:02.345000",
                  event_message: "warning from function",
                  severity_text: "warning",
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );

    const timestampStart = Date.UTC(2026, 7, 22, 0, 1, 2, 345);
    const timestampEnd = timestampStart + 1;
    const response = await getSupabaseProjectLogs("proj-1", {
      timestampStart,
      timestampEnd,
      organizationSlug: "org-1",
      limit: 250,
    });

    const requestUrl = new URL(String(vi.mocked(fetch).mock.calls[0][0]));
    expect(requestUrl.pathname).toBe(
      "/v1/projects/proj-1/analytics/endpoints/logs",
    );
    const sql = requestUrl.searchParams.get("sql");
    expect(sql).toContain("FROM logs");
    expect(sql).toContain("WHERE source = 'function_logs'");
    expect(sql).toContain(
      `timestamp >= fromUnixTimestamp64Milli(${timestampStart})`,
    );
    expect(sql).toContain(
      `timestamp < fromUnixTimestamp64Milli(${timestampEnd})`,
    );
    // The provider's log id is selected so callers can deduplicate.
    expect(sql).toMatch(/SELECT\s+id,/);
    // Newest first, so a capped page keeps the most recent rows.
    expect(sql).toContain("ORDER BY timestamp DESC");
    expect(sql).toContain("LIMIT 250");
    expect(sql).not.toContain("FROM function_logs");
    expect(sql).not.toContain("metadata");
    expect(sql).not.toContain("TIMESTAMP_MICROS");
    expect(requestUrl.searchParams.get("iso_timestamp_start")).toBe(
      "2026-08-22T00:01:00.000Z",
    );
    expect(requestUrl.searchParams.get("iso_timestamp_end")).toBe(
      "2026-08-22T00:02:00.000Z",
    );
    expect(response).toEqual({
      result: [
        {
          id: "log-1",
          timestamp: Date.UTC(2026, 7, 22, 0, 1, 2, 345),
          event_message: "warning from function",
          level: "warn",
        },
      ],
      error: undefined,
    });
  });

  it("rejects windows the provider would refuse", async () => {
    const start = Date.UTC(2026, 7, 22, 0, 0, 0);
    await expect(
      getSupabaseProjectLogs("proj-1", {
        timestampStart: start,
        timestampEnd: start + 24 * 60 * 60 * 1000 + 60_000,
      }),
    ).rejects.toMatchObject({ kind: DyadErrorKind.Validation });
    // Exactly 24 hours of SQL time can exceed the API limit after rounding.
    await expect(
      getSupabaseProjectLogs("proj-1", {
        timestampStart: start + 1,
        timestampEnd: start + 1 + 24 * 60 * 60 * 1000,
      }),
    ).rejects.toMatchObject({ kind: DyadErrorKind.Validation });
    await expect(
      getSupabaseProjectLogs("proj-1", {
        timestampStart: start,
        timestampEnd: start,
      }),
    ).rejects.toMatchObject({ kind: DyadErrorKind.Validation });
  });

  it("rejects rows without a provider log id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              result: [{ timestamp: 1, event_message: "no id" }],
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(
      getSupabaseProjectLogs("proj-1", {
        timestampStart: 0,
        timestampEnd: 60_000,
        organizationSlug: "org-1",
      }),
    ).rejects.toMatchObject({ kind: DyadErrorKind.External });
  });

  it("classifies an unauthorized logs request as an auth error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("denied", { status: 403 })),
    );
    await expect(
      getSupabaseProjectLogs("proj-1", {
        timestampStart: 0,
        timestampEnd: 60_000,
        organizationSlug: "org-1",
      }),
    ).rejects.toMatchObject({ kind: DyadErrorKind.Auth });
  });

  it("passes the caller's signal to the request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ result: [] }), { status: 200 }),
      ),
    );
    const controller = new AbortController();
    await getSupabaseProjectLogs("proj-1", {
      timestampStart: 0,
      timestampEnd: 60_000,
      organizationSlug: "org-1",
      signal: controller.signal,
    });
    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });
});

describe("classifyManagementApiError", () => {
  it("maps a Management API 401/403 to an Auth DyadError", () => {
    for (const status of [401, 403]) {
      const error = classifyManagementApiError(
        new SupabaseManagementAPIError(
          // Built from `status`, so the 401 iteration doesn't carry a message
          // claiming 403 — a mislabelled fixture can't catch a regression that
          // depends on the reported status, and makes failures harder to read.
          `Failed to get project api keys: ${
            status === 401 ? "Unauthorized" : "Forbidden"
          } (${status})`,
          new Response(null, { status }),
        ),
        "update this app's API key",
      );

      expect(isDyadError(error)).toBe(true);
      // Auth is telemetry-filtered and drives the reconnect path; an
      // unclassified error would be reported as a product exception instead.
      expect((error as DyadError).kind).toBe(DyadErrorKind.Auth);
    }
  });

  it("preserves an already-classified DyadError", () => {
    const original = new DyadError("nope", DyadErrorKind.Precondition);

    expect(classifyManagementApiError(original, "do a thing")).toBe(original);
  });

  it("leaves unrelated failures alone", () => {
    const original = new Error("socket hang up");

    expect(classifyManagementApiError(original, "do a thing")).toBe(original);
  });
});

describe("createSupabaseProject", () => {
  const CREDENTIALS = {
    supabase: {
      organizations: {
        "acme-org": {
          accessToken: { value: "organization-token" },
          refreshToken: { value: "organization-refresh" },
          expiresIn: 3600,
          tokenTimestamp: Date.now(),
        },
      },
    },
  };

  beforeEach(() => {
    vi.mocked(readSettings).mockReturnValue(CREDENTIALS as never);
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(readSettings).mockReturnValue({} as never);
  });

  const created = (body: unknown, status = 201) =>
    vi
      .mocked(fetch)
      .mockResolvedValue(new Response(JSON.stringify(body), { status }));

  // The single highest-consequence line on this path. Credentials are keyed by
  // the slug, and this value is written to the app row, so echoing back
  // Supabase's canonical `organization_id` would leave the app unable to
  // authenticate against its own project.
  it("keeps the organization slug it was given, not the one echoed back", async () => {
    created({
      id: "proj-abc",
      name: "My App",
      region: "us-east-1",
      organization_id: "canonical-org-id",
      status: "COMING_UP",
    });

    await expect(
      createSupabaseProject({
        name: "My App",
        organizationSlug: "acme-org",
        region: "us-east-1",
      }),
    ).resolves.toMatchObject({
      id: "proj-abc",
      organizationSlug: "acme-org",
    });
  });

  it("accepts a 200 as readily as a 201", async () => {
    created({ id: "proj-abc", name: "My App", region: "us-east-1" }, 200);

    await expect(
      createSupabaseProject({
        name: "My App",
        organizationSlug: "acme-org",
        region: "us-east-1",
      }),
    ).resolves.toMatchObject({ id: "proj-abc" });
  });

  // A 2xx means Supabase accepted the create, so a project probably exists even
  // though we cannot name it. Callers key off this code to warn the user rather
  // than invite a retry that mints a second one.
  // An unreadable body is the same situation as a missing ref: Supabase took
  // the create. Letting the parse throw would classify it as an ordinary
  // failure, leaving the form inviting a retry that mints a second project.
  it("marks a 2xx whose body cannot be parsed as created but unlinked", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response("not json at all", { status: 201 }),
    );

    await expect(
      createSupabaseProject({
        name: "My App",
        organizationSlug: "acme-org",
        region: "us-east-1",
      }),
    ).rejects.toMatchObject({
      code: SUPABASE_PROJECT_CREATED_BUT_UNLINKED,
    });
  });

  it("marks a 2xx with no project ref as created but unlinked", async () => {
    created({});

    await expect(
      createSupabaseProject({
        name: "My App",
        organizationSlug: "acme-org",
        region: "us-east-1",
      }),
    ).rejects.toMatchObject({
      code: SUPABASE_PROJECT_CREATED_BUT_UNLINKED,
    });
  });

  // Why this path uses raw fetch rather than the SDK's createProject(), which
  // discards the response body: the body is where Supabase explains the
  // failures users actually hit.
  it("keeps Supabase's own explanation of a refusal", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({ message: "free tier project limit reached" }),
        { status: 403, statusText: "Forbidden" },
      ),
    );

    await expect(
      createSupabaseProject({
        name: "My App",
        organizationSlug: "acme-org",
        region: "us-east-1",
      }),
    ).rejects.toThrow(/free tier project limit reached/);
  });
});
