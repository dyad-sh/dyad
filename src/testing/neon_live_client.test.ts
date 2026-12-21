// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "napi_live_key_that_must_not_leak";

interface FailedRequest {
  config?: { headers?: Record<string, unknown> };
  response?: {
    status?: number;
    config?: { headers?: Record<string, unknown> };
  };
}

describe("live Neon client", () => {
  let server: http.Server;
  let origin: string;
  let receivedAuthorization: string | undefined;

  beforeEach(async () => {
    vi.resetModules();
    receivedAuthorization = undefined;
    server = http.createServer((req, res) => {
      receivedAuthorization = req.headers.authorization;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "", message: "unauthorized" }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("strips the API key from a failed request's error", async () => {
    vi.stubEnv("DYAD_LIVE_NEON_API_KEY", KEY);
    const { liveNeon } = await import("./neon_live_client");

    const error = await liveNeon.instance
      .get("/projects", { baseURL: origin })
      .then(
        () => {
          throw new Error("expected the request to fail");
        },
        (failure: unknown) => failure,
      );

    // The key was sent, so the error had it to strip.
    expect(receivedAuthorization).toBe(`Bearer ${KEY}`);
    const failure = error as FailedRequest;
    expect(failure.response?.status).toBe(401);
    expect(failure.config?.headers?.Authorization).toBe("[redacted]");
    expect(failure.response?.config?.headers?.Authorization).toBe("[redacted]");
    expect(failure).not.toHaveProperty("request");
    expect(failure.response).not.toHaveProperty("request");
    // Nothing a failing test could print carries the key.
    expect(inspect(error, { depth: Infinity })).not.toContain(KEY);
  });

  it("fails a required live run that has no key", async () => {
    vi.stubEnv("DYAD_LIVE_NEON_REQUIRED", "1");
    vi.stubEnv("DYAD_LIVE_NEON_API_KEY", "");

    await expect(import("./neon_live_client")).rejects.toThrow(
      /DYAD_LIVE_NEON_API_KEY is not set/,
    );
  });

  it("loads without a key when the live run isn't required", async () => {
    vi.stubEnv("DYAD_LIVE_NEON_REQUIRED", "");
    vi.stubEnv("DYAD_LIVE_NEON_API_KEY", "");

    const { LIVE_NEON_API_KEY } = await import("./neon_live_client");
    expect(LIVE_NEON_API_KEY).toBe("");
  });
});
