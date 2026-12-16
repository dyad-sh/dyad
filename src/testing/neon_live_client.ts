// The Neon API client the live Neon suites run against
// (src/ipc/handlers/__tests__/neon_live/ and neon_revert.live.integration.test.tsx).
//
// Imports nothing from the app: each suite's mock of
// `@/neon_admin/neon_management_client` loads this module from its factory, and
// an app import here could load the very module being mocked.
import { createApiClient } from "@neondatabase/api-client";
import { neonConfig } from "@neondatabase/serverless";
import { fetch as undiciFetch } from "undici";
import WebSocket from "ws";

import type * as NeonManagementClient from "@/neon_admin/neon_management_client";

/** A Neon API key. The live suites are skipped without one. */
export const LIVE_NEON_API_KEY = process.env.DYAD_LIVE_NEON_API_KEY;

// `npm run test:live:neon` sets DYAD_LIVE_NEON_REQUIRED, so a run without a
// key fails here instead of passing with every suite skipped.
if (process.env.DYAD_LIVE_NEON_REQUIRED === "1" && !LIVE_NEON_API_KEY) {
  throw new Error(
    "DYAD_LIVE_NEON_API_KEY is not set. npm run test:live:neon runs against the real Neon API and needs the key of a dedicated Neon test account.",
  );
}

// The integration project runs in happy-dom, whose browser-style XHR and fetch
// drop the Authorization header on cross-origin requests. Use Node's network
// stack, as the Electron main process does.
export const liveNeon = createApiClient({
  apiKey: LIVE_NEON_API_KEY ?? "unset",
  adapter: "http",
});

// A failed request's error carries its config and request, and Vitest prints an
// error's properties when a test fails on it. The config holds the key twice:
// in the Authorization header, and as `apiKey`, which createApiClient passes
// to axios with the rest of its options. Strip them so a failure can't print
// the live key.
liveNeon.instance.interceptors.response.use(undefined, (error: unknown) => {
  redactCredentials(error);
  return Promise.reject(error);
});

function redactCredentials(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  const failure = error as {
    config?: RequestConfig;
    request?: unknown;
    response?: { config?: RequestConfig };
  };
  for (const config of [failure.config, failure.response?.config]) {
    if (!config) continue;
    if (config.headers) config.headers.Authorization = "[redacted]";
    if ("apiKey" in config) config.apiKey = "[redacted]";
  }
  delete failure.request;
  if (failure.response)
    delete (failure.response as { request?: unknown }).request;
}

interface RequestConfig {
  headers?: Record<string, unknown>;
  apiKey?: unknown;
}

/** Point fetch and the Neon serverless driver at Node's network stack. */
export function useNodeNetworking(): void {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  neonConfig.webSocketConstructor = WebSocket;
}

/** The organization the app creates and lists projects in: the first one. */
export async function liveNeonOrganizationId(): Promise<string> {
  const { data } = await liveNeon.getCurrentUserOrganizations();
  return data.organizations[0].id;
}

/**
 * The management client with its Neon client swapped for the live one.
 *
 * Both exports are replaced: the real `getNeonOrganizationId` calls the
 * module's own `getNeonClient`, which a mock of the export cannot reach. Any
 * other function that does the same, such as `getCachedEmailPasswordConfig`,
 * still needs a signed-in account, so the suites read those values from Neon
 * directly.
 */
export function withLiveNeonClient(
  original: typeof NeonManagementClient,
): typeof NeonManagementClient {
  return {
    ...original,
    getNeonClient: async () => liveNeon,
    getNeonOrganizationId: liveNeonOrganizationId,
  };
}
