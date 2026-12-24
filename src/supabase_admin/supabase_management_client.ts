import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withLock } from "../ipc/utils/lock_utils";
import { readSettings, writeSettings } from "../main/settings";
import {
  SupabaseManagementAPI,
  SupabaseManagementAPIError,
} from "@dyad-sh/supabase-management-js";
import log from "electron-log";
import { IS_TEST_BUILD } from "../ipc/utils/test_utils";
import { SUPABASE_PROJECT_CREATED_BUT_UNLINKED } from "../ipc/types/supabase";
import type { SupabaseOrganizationCredentials } from "../lib/schemas";
import { publishQueryInvalidations } from "@/ipc/utils/query_invalidation_delivery";
import {
  fetchWithRetry,
  RateLimitError,
  retryWithRateLimit,
} from "../ipc/utils/retryWithRateLimit";
import { DyadError, DyadErrorKind, isDyadError } from "@/errors/dyad_error";
import { enqueueSupabaseDeploy } from "./supabase_deploy_queue";
import {
  isSupabaseRefreshRejected,
  SupabaseTokenRefreshError,
} from "./supabase_errors";
import { abortable } from "../ipc/utils/abortable";
import {
  getSupabaseSelfHostedInstance,
  getSupabaseSelfHostedInstanceSummary,
  getSupabaseSelfHostedSshAccess,
  isSupabaseSelfHostedProject,
  type SupabaseSelfHostedInstance,
} from "./supabase_self_hosted_store";
import { runSupabaseSelfHostedQuery } from "./supabase_self_hosted_client";
import {
  assertSupabaseFunctionDeploysSupported,
  SupabaseFunctionsUnsupportedError,
} from "./supabase_function_sync_skip";
import {
  deleteSupabaseSelfHostedFunction,
  deploySupabaseSelfHostedFunction,
  readSupabaseSelfHostedFunctionLogs,
} from "./supabase_self_hosted_functions";
import {
  recordSupabaseSelfHostedFunctionDelete,
  recordSupabaseSelfHostedFunctionDeploy,
} from "./supabase_self_hosted_function_updates";
import {
  appOperationCoordinator,
  readAppResource,
  type AppOperationContext,
} from "@/ipc/services/app_operation_coordinator";
import { runWorkspaceScopedOperation } from "@/ipc/services/workspace_coordination";
import { getDyadAppPath } from "@/paths/paths";
import {
  SUPABASE_LOGS_MAX_WINDOW_MS,
  SUPABASE_LOGS_PAGE_SIZE,
  SUPABASE_LOGS_ROUNDING_MS,
} from "@/shared/supabase_edge_logs";
import {
  deferSupabaseFunctionSyncForRecording,
  SupabaseFunctionSyncDeferredError,
  type DeferredSupabaseFunctionSync,
} from "./supabase_recording_deferred_sync";

const fsPromises = fs.promises;

const logger = log.scope("supabase_management_client");

// Supabase can briefly reject a newly issued OAuth token while it propagates
// to the Management API. Keep this retry window short and limited to 401s.
const ORGANIZATION_AUTH_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;

// ─────────────────────────────────────────────────────────────────────
// Interfaces for file collection and caching
// ─────────────────────────────────────────────────────────────────────

export interface SupabaseUploadFile {
  readonly relativePath: string;
  readonly content: Blob;
}

export interface SupabaseFunctionSnapshot {
  readonly files: readonly SupabaseUploadFile[];
  readonly entrypointPath: string;
  readonly importMapRelPath: string;
}

export const SUPABASE_DEPLOY_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** Caller cancellation plus a deadline for one request attempt. */
function deploymentSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SUPABASE_DEPLOY_REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * The chat worktree a deployment captures its function files from, instead
 * of the app's own folder.
 */
export interface SupabaseDeploymentSourceWorkspace {
  /** `workspaceRuntimeId(workspaceId)`: the worktree's coordination key. */
  coordinationKey: number;
  /** The worktree's app folder. It never moves while the worktree exists. */
  appPath: string;
}

/** Retain deployment ownership after callers release their snapshot preparation claims. */
export async function withSupabaseFunctionDeployment<T>(
  target: {
    appId: number;
    supabaseProjectId: string;
    signal?: AbortSignal;
    operation?: string;
    /**
     * What this deployment syncs. While a recording holds the app's
     * `supabase-functions` claim, it is registered to run after the recording
     * ends and `SupabaseFunctionSyncDeferredError` is thrown instead.
     */
    sync: Omit<DeferredSupabaseFunctionSync, "supabaseProjectId">;
    /**
     * Set when the files come from a chat's isolated worktree. The callback
     * then receives the worktree's folder, read-claimed on the worktree's
     * key, while project ownership (`provider`, `supabase-functions`) stays
     * on the app. Such a deployment is refused during a recording instead of
     * deferred: the deferred sync reconciles from the app's folder, which
     * does not have the chat's version yet.
     */
    sourceWorkspace?: SupabaseDeploymentSourceWorkspace;
  },
  operation: (context: AppOperationContext, appPath: string) => Promise<T>,
): Promise<T> {
  assertSupabaseFunctionDeploysSupported(target.supabaseProjectId);
  const { sourceWorkspace } = target;
  // Same synchronous step as admission below, so a recording cannot start
  // between this check and the coordinator's own recording refusal.
  if (
    !sourceWorkspace &&
    deferSupabaseFunctionSyncForRecording(target.appId, {
      ...target.sync,
      supabaseProjectId: target.supabaseProjectId,
    })
  ) {
    throw new SupabaseFunctionSyncDeferredError();
  }
  const name = target.operation ?? "deploy app Supabase functions";
  const deploy = async (context: AppOperationContext) => {
    const { db } = await import("@/db");
    const { apps } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const app = await db.query.apps.findFirst({
      where: eq(apps.id, target.appId),
    });
    if (!app || app.supabaseProjectId !== target.supabaseProjectId) {
      throw new DyadError(
        "This app's Supabase project changed before deployment. Run the request again against the current project.",
        DyadErrorKind.Precondition,
      );
    }
    return operation(
      context,
      sourceWorkspace?.appPath ?? getDyadAppPath(app.path),
    );
  };
  const admitted = sourceWorkspace
    ? runWorkspaceScopedOperation(
        {
          appId: target.appId,
          workspaceKey: sourceWorkspace.coordinationKey,
          operation: name,
          appResources: [
            readAppResource("app-path"),
            readAppResource("provider"),
            "supabase-functions",
          ],
          workspaceResources: [readAppResource("repository")],
          signal: target.signal,
          allowCompatibleQueueBypass: true,
          refuseWhenRecording: "update this chat's Supabase functions",
        },
        deploy,
      )
    : appOperationCoordinator.run(
        {
          appId: target.appId,
          operation: name,
          resources: [
            readAppResource("app-path"),
            readAppResource("provider"),
            readAppResource("repository"),
            "supabase-functions",
          ],
          signal: target.signal,
          allowCompatibleQueueBypass: true,
          refuseWhenRecording: "deploy Supabase functions",
        },
        deploy,
      );
  return admitted.catch((error: unknown) => {
    // Aborted fetches, backoffs and throwIfAborted() raise DOMExceptions;
    // report a user cancel as one rather than as a product exception.
    if (target.signal?.aborted && !isDyadError(error)) {
      throw new DyadError(
        "Supabase function deployment was cancelled.",
        DyadErrorKind.UserCancelled,
        { cause: error },
      );
    }
    throw error;
  });
}

interface ZipFileEntry {
  relativePath: string;
  content: Buffer;
  date: Date;
}

export interface FileStatEntry {
  absolutePath: string;
  relativePath: string;
  mtimeMs: number;
  size: number;
}

interface CachedSharedFiles {
  signature: string;
  files: ZipFileEntry[];
}

interface FunctionFilesResult {
  files: ZipFileEntry[];
  signature: string;
  entrypointPath: string;
  cacheKey: string;
}

export interface DeployedFunctionResponse {
  id: string;
  slug: string;
  name: string;
  status: "ACTIVE" | "REMOVED" | "THROTTLED";
  version: number;
  created_at?: number;
  updated_at?: number;
  verify_jwt?: boolean;
  import_map?: boolean;
  entrypoint_path?: string;
  import_map_path?: string;
  ezbr_sha256?: string;
}

export interface SupabaseProjectLog {
  /** Provider-assigned log id; unique per project. */
  id: string;
  timestamp: number;
  event_message: string;
  level: "info" | "warn" | "error";
}

export interface SupabaseProjectLogsResponse {
  result: SupabaseProjectLog[];
  error?: unknown;
}

/** Deadline for one logs request attempt, not counting rate-limit backoff. */
export const SUPABASE_LOGS_ATTEMPT_TIMEOUT_MS = 20_000;

const SupabaseProjectLogApiSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  timestamp: z.union([z.string(), z.number()]),
  event_message: z.string(),
  severity_text: z.string().nullish(),
});

const SupabaseProjectLogsApiResponseSchema = z
  .object({
    result: z.array(SupabaseProjectLogApiSchema).optional(),
    error: z.unknown().optional(),
  })
  .refine(({ result, error }) => result !== undefined || Boolean(error), {
    path: ["result"],
    message: "Expected a result array for a successful logs query.",
  });

function parseSupabaseLogTimestamp(timestamp: string | number): number {
  if (typeof timestamp === "number") {
    return timestamp;
  }

  // ClickHouse returns UTC DateTime64 values without always including a zone.
  // Date.parse treats a zone-less timestamp as local time, so make UTC explicit.
  const hasTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp);
  return Date.parse(hasTimeZone ? timestamp : `${timestamp}Z`);
}

function normalizeSupabaseLogLevel(
  severityText: string | null | undefined,
): SupabaseProjectLog["level"] {
  switch (severityText?.toLowerCase()) {
    case "warn":
    case "warning":
      return "warn";
    case "alert":
    case "critical":
    case "emergency":
    case "error":
    case "fatal":
    case "panic":
      return "error";
    default:
      return "info";
  }
}

export interface SupabaseProjectBranch {
  id: string;
  name: string;
  is_default: boolean;
  project_ref: string;
  parent_project_ref: string;
}

// Caches for shared files to avoid re-reading unchanged files
const sharedFilesCache = new Map<string, CachedSharedFiles>();

/**
 * Checks if the Supabase access token is expired or about to expire
 * Returns true if token needs to be refreshed
 */
function isTokenExpired(expiresIn?: number): boolean {
  if (!expiresIn) return true;

  // Get when the token was saved (expiresIn is stored at the time of token receipt)
  const settings = readSettings();
  const tokenTimestamp = settings.supabase?.tokenTimestamp || 0;
  const currentTime = Math.floor(Date.now() / 1000);

  // Check if the token is expired or about to expire (within 5 minutes)
  return currentTime >= tokenTimestamp + expiresIn - 300;
}

/**
 * Refreshes the Supabase access token using the refresh token
 * Updates settings with new tokens and expiration time
 */
let refreshSupabaseTokenPromise: Promise<void> | null = null;

async function refreshSupabaseTokenOnce(): Promise<void> {
  const settings = readSettings();
  const refreshToken = settings.supabase?.refreshToken?.value;

  if (settings.supabase?.reconnectRequired) {
    throw new SupabaseTokenRefreshError(401);
  }

  if (!isTokenExpired(settings.supabase?.expiresIn)) {
    return;
  }

  if (!refreshToken) {
    requireSupabaseReconnection({ rejectedRefreshToken: refreshToken });
    throw new DyadError(
      "Supabase refresh token not found. Please authenticate first.",
      DyadErrorKind.Auth,
    );
  }

  try {
    // Make request to Supabase refresh endpoint
    const response = await fetch(
      "https://supabase-oauth.dyad.sh/api/connect-supabase/refresh",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refreshToken }),
      },
    );

    if (!response.ok) {
      if (isSupabaseRefreshRejected(response.status)) {
        requireSupabaseReconnection({ rejectedRefreshToken: refreshToken });
      }
      throw new SupabaseTokenRefreshError(response.status);
    }

    const {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn,
    } = await response.json();

    // A sign-in that landed mid-request saved newer credentials; keep them.
    if (!hasStoredRefreshToken(refreshToken)) {
      logger.info(
        "Discarding a Supabase token refresh: the credentials changed while it was in flight.",
      );
      return;
    }

    // Re-read settings right before writing to get latest state
    const freshSettings = readSettings();
    // Update settings with new tokens, preserving existing fields (e.g. organizations map)
    writeSettings({
      supabase: {
        ...freshSettings.supabase,
        accessToken: {
          value: accessToken,
        },
        refreshToken: {
          value: newRefreshToken,
        },
        expiresIn,
        tokenTimestamp: Math.floor(Date.now() / 1000), // Store current timestamp
        reconnectRequired: false,
      },
    });
  } catch (error) {
    logger.error("Error refreshing Supabase token:", error);
    throw error;
  }
}

export function refreshSupabaseToken(): Promise<void> {
  if (!refreshSupabaseTokenPromise) {
    refreshSupabaseTokenPromise = refreshSupabaseTokenOnce().finally(() => {
      refreshSupabaseTokenPromise = null;
    });
  }
  return refreshSupabaseTokenPromise;
}

/**
 * Whether the stored credentials still hold the refresh token a refresh
 * request started with. OAuth sign-in or a disconnect can replace or remove
 * them while the request is in flight, and its result must not touch the
 * credentials that replaced them.
 */
function hasStoredRefreshToken(
  refreshToken: string | undefined,
  organizationSlug?: string,
): boolean {
  const supabase = readSettings().supabase;
  const credentials = organizationSlug
    ? supabase?.organizations?.[organizationSlug]
    : supabase;
  return credentials?.refreshToken?.value === refreshToken;
}

/**
 * Latches reconnection for the credentials whose refresh token was rejected.
 * Skipped when the stored refresh token has since changed, so a stale
 * rejection cannot flag credentials a new sign-in just saved.
 */
function requireSupabaseReconnection({
  organizationSlug,
  rejectedRefreshToken,
}: {
  organizationSlug?: string;
  rejectedRefreshToken: string | undefined;
}): void {
  const supabase = readSettings().supabase;
  if (!supabase) return;
  if (!hasStoredRefreshToken(rejectedRefreshToken, organizationSlug)) {
    logger.info(
      "Ignoring a rejected Supabase token refresh: the credentials changed while it was in flight.",
    );
    return;
  }

  if (organizationSlug) {
    const organization = supabase.organizations?.[organizationSlug];
    if (!organization || organization.reconnectRequired) return;
    writeSettings({
      supabase: {
        ...supabase,
        organizations: {
          ...supabase.organizations,
          [organizationSlug]: { ...organization, reconnectRequired: true },
        },
      },
    });
  } else {
    if (supabase.reconnectRequired) return;
    writeSettings({ supabase: { ...supabase, reconnectRequired: true } });
  }
  publishQueryInvalidations([
    { family: "provider-status", provider: "supabase" },
  ]);
}

// Function to get the Supabase Management API client
export async function getSupabaseClient({
  organizationSlug,
}: { organizationSlug?: string | null } = {}): Promise<SupabaseManagementAPI> {
  // If organizationSlug provided, use organization-specific credentials
  if (organizationSlug) {
    return getSupabaseClientForOrganization(organizationSlug);
  }

  // Otherwise fall back to legacy single-account credentials
  const settings = readSettings();

  if (settings.supabase?.reconnectRequired) {
    throw new SupabaseTokenRefreshError(401);
  }

  // Check if Supabase token exists in settings
  const supabaseAccessToken = settings.supabase?.accessToken?.value;
  const expiresIn = settings.supabase?.expiresIn;

  if (!supabaseAccessToken) {
    throw new DyadError(
      "Supabase access token not found. Please authenticate first.",
      DyadErrorKind.Auth,
    );
  }

  // Check if token needs refreshing
  if (isTokenExpired(expiresIn)) {
    await withLock("refresh-supabase-token", refreshSupabaseToken);
    // Get updated settings after refresh
    const updatedSettings = readSettings();
    const newAccessToken = updatedSettings.supabase?.accessToken?.value;

    if (!newAccessToken) {
      throw new DyadError(
        "Failed to refresh Supabase access token",
        DyadErrorKind.Auth,
      );
    }

    return new SupabaseManagementAPI({
      accessToken: newAccessToken,
    });
  }

  return new SupabaseManagementAPI({
    accessToken: supabaseAccessToken,
  });
}

// ─────────────────────────────────────────────────────────────────────
// Multi-organization support
// ─────────────────────────────────────────────────────────────────────

/**
 * Checks if an organization's token is expired or about to expire.
 */
function isOrganizationTokenExpired(
  org: SupabaseOrganizationCredentials,
): boolean {
  if (!org.expiresIn || !org.tokenTimestamp) return true;

  const currentTime = Math.floor(Date.now() / 1000);
  // Check if the token is expired or about to expire (within 5 minutes)
  return currentTime >= org.tokenTimestamp + org.expiresIn - 300;
}

/**
 * Refreshes the Supabase access token for a specific organization.
 */
async function refreshSupabaseTokenForOrganization(
  organizationSlug: string,
): Promise<void> {
  const settings = readSettings();
  const org = settings.supabase?.organizations?.[organizationSlug];

  if (!org) {
    throw new DyadError(
      `Supabase organization ${organizationSlug} not found. Please authenticate first.`,
      DyadErrorKind.Auth,
    );
  }

  if (org.reconnectRequired) {
    throw new SupabaseTokenRefreshError(401);
  }

  if (!isOrganizationTokenExpired(org)) {
    return;
  }

  const refreshToken = org.refreshToken?.value;
  if (!refreshToken) {
    requireSupabaseReconnection({
      organizationSlug,
      rejectedRefreshToken: refreshToken,
    });
    throw new DyadError(
      "Supabase refresh token not found. Please authenticate first.",
      DyadErrorKind.Auth,
    );
  }

  try {
    const response = await fetch(
      "https://supabase-oauth.dyad.sh/api/connect-supabase/refresh",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refreshToken }),
      },
    );

    if (!response.ok) {
      if (isSupabaseRefreshRejected(response.status)) {
        requireSupabaseReconnection({
          organizationSlug,
          rejectedRefreshToken: refreshToken,
        });
      }
      throw new SupabaseTokenRefreshError(response.status);
    }

    const {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn,
    } = await response.json();

    // A sign-in that landed mid-request saved newer credentials, and a
    // disconnect removed them; either way, do not overwrite with this result.
    if (!hasStoredRefreshToken(refreshToken, organizationSlug)) {
      logger.info(
        `Discarding a Supabase token refresh for organization ${organizationSlug}: the credentials changed while it was in flight.`,
      );
      return;
    }

    // Re-read settings right before writing to avoid stale-read race conditions.
    // The async fetch above may take time, during which other org credentials
    // could be written. Reading here ensures we merge into the latest state.
    const freshSettings = readSettings();
    const existingOrgs = freshSettings.supabase?.organizations ?? {};
    writeSettings({
      supabase: {
        ...freshSettings.supabase,
        organizations: {
          ...existingOrgs,
          [organizationSlug]: {
            ...existingOrgs[organizationSlug],
            accessToken: {
              value: accessToken,
            },
            refreshToken: {
              value: newRefreshToken,
            },
            expiresIn,
            tokenTimestamp: Math.floor(Date.now() / 1000),
            reconnectRequired: false,
          },
        },
      },
    });
  } catch (error) {
    logger.error(
      `Error refreshing Supabase token for organization ${organizationSlug}:`,
      error,
    );
    throw error;
  }
}

/**
 * Gets a Supabase Management API client for a specific organization.
 */
export async function getSupabaseClientForOrganization(
  organizationSlug: string,
): Promise<SupabaseManagementAPI> {
  const settings = readSettings();
  const org = settings.supabase?.organizations?.[organizationSlug];

  if (!org) {
    throw new DyadError(
      `Supabase organization ${organizationSlug} not found. Please authenticate first.`,
      DyadErrorKind.Auth,
    );
  }

  if (org.reconnectRequired) {
    throw new SupabaseTokenRefreshError(401);
  }

  const accessToken = org.accessToken?.value;
  if (!accessToken) {
    throw new DyadError(
      `Supabase access token not found for organization ${organizationSlug}. Please authenticate first.`,
      DyadErrorKind.Auth,
    );
  }

  // Check if token needs refreshing
  if (isOrganizationTokenExpired(org)) {
    await withLock(`refresh-supabase-token-${organizationSlug}`, () =>
      refreshSupabaseTokenForOrganization(organizationSlug),
    );
    // Get updated settings after refresh
    const updatedSettings = readSettings();
    const updatedOrg =
      updatedSettings.supabase?.organizations?.[organizationSlug];
    const newAccessToken = updatedOrg?.accessToken?.value;

    if (!newAccessToken) {
      throw new DyadError(
        `Failed to refresh Supabase access token for organization ${organizationSlug}`,
        DyadErrorKind.Auth,
      );
    }

    return new SupabaseManagementAPI({
      accessToken: newAccessToken,
    });
  }

  return new SupabaseManagementAPI({
    accessToken,
  });
}

/**
 * Lists organizations for a given access token.
 */
export async function listSupabaseOrganizations(
  accessToken: string,
): Promise<SupabaseOrganizationDetails[]> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchWithRetry(
      "https://api.supabase.com/v1/organizations",
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
      "List Supabase organizations",
    );

    if (response.status === 200) {
      const organizations: SupabaseOrganizationDetails[] =
        await response.json();
      return organizations;
    }

    const errorText = await response.text();
    const retryDelay = ORGANIZATION_AUTH_RETRY_DELAYS_MS[attempt];
    if (response.status === 401 && retryDelay !== undefined) {
      logger.warn(
        `Supabase organizations request was unauthorized; retrying in ${retryDelay}ms (attempt ${attempt + 2}/${ORGANIZATION_AUTH_RETRY_DELAYS_MS.length + 1})`,
      );
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
      continue;
    }

    logger.error(
      `Failed to fetch organizations (${response.status}): ${errorText}`,
    );
    throw new SupabaseManagementAPIError(
      `Failed to fetch organizations: ${response.statusText}`,
      response,
    );
  }
}

export interface SupabaseOrganizationMember {
  userId: string;
  email: string;
  role: string; // "Owner" | "Member" | etc.
  username?: string;
}

interface SupabaseRawMember {
  user_id: string;
  primary_email?: string;
  email: string;
  role_name: string;
  username?: string;
}

/**
 * Gets members of a Supabase organization.
 */
export async function getOrganizationMembers(
  organizationSlug: string,
): Promise<SupabaseOrganizationMember[]> {
  if (IS_TEST_BUILD) {
    return [
      {
        userId: "fake-user-id",
        email: "owner@example.com",
        role: "Owner",
        username: "owner",
      },
    ];
  }

  const client = await getSupabaseClientForOrganization(organizationSlug);
  const accessToken = (client as any).options.accessToken;

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/organizations/${organizationSlug}/members`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    `Get organization members for ${organizationSlug}`,
  );

  if (response.status !== 200) {
    const errorText = await response.text();
    logger.error(
      `Failed to fetch organization members (${response.status}): ${errorText}`,
    );
    throw new SupabaseManagementAPIError(
      `Failed to fetch organization members: ${response.statusText}`,
      response,
    );
  }

  const members: SupabaseRawMember[] = await response.json();
  return members.map((m) => ({
    userId: m.user_id,
    email: m.primary_email || m.email,
    role: m.role_name,
    username: m.username,
  }));
}

export interface SupabaseOrganizationDetails {
  id: string;
  name: string;
  slug: string;
}

/**
 * Gets details about a Supabase organization.
 */
export async function getOrganizationDetails(
  organizationSlug: string,
): Promise<SupabaseOrganizationDetails> {
  if (IS_TEST_BUILD) {
    return {
      id: organizationSlug,
      name: "Fake Organization",
      slug: "fake-org",
    };
  }

  const client = await getSupabaseClientForOrganization(organizationSlug);
  const accessToken = (client as any).options.accessToken;

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/organizations/${organizationSlug}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    `Get organization details for ${organizationSlug}`,
  );

  if (response.status !== 200) {
    const errorText = await response.text();
    logger.error(
      `Failed to fetch organization details (${response.status}): ${errorText}`,
    );
    throw new SupabaseManagementAPIError(
      `Failed to fetch organization details: ${response.statusText}`,
      response,
    );
  }

  const org = await response.json();
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
  };
}

export async function getSupabaseProjectName(
  projectId: string,
  organizationSlug?: string,
): Promise<string> {
  if (IS_TEST_BUILD) {
    return "Fake Supabase Project";
  }

  const selfHosted = getSupabaseSelfHostedInstanceSummary(projectId);
  if (selfHosted) return selfHosted.name;

  const supabase = await getSupabaseClient({ organizationSlug });
  const projects = await retryWithRateLimit(
    () => supabase.getProjects(),
    `Get Supabase projects for ${projectId}`,
  );
  const project = projects?.find((p) => p.id === projectId);
  return project?.name || `<project not found for: ${projectId}>`;
}

/**
 * A project API key as returned by the Management API. A project can carry both
 * the new-format keys (`publishable` / `secret`) and the legacy JWT pair
 * (`anon` / `service_role`, typed `legacy`) — and Supabase keeps listing the
 * legacy pair after it's been disabled in the dashboard, so presence here says
 * nothing about whether a key still works.
 */
export interface SupabaseApiKey {
  name: string;
  /**
   * Absent or null for a secret key fetched without `reveal` — Supabase lists
   * the entry but withholds its value. Every consumer has to guard before using
   * it; a redacted entry is a key that exists, not a key you can authenticate
   * with.
   */
  api_key?: string | null;
  type?: "publishable" | "secret" | "legacy" | null;
}

/**
 * Validated at the boundary rather than asserted, because this response decides
 * which key the app authenticates with and which key admin calls use. A 200
 * carrying something other than an array (an error envelope, a paginated
 * wrapper) would otherwise surface as an unclassified `TypeError` from
 * `keys.find` — and inside `detectLegacyAppKey`, which swallows failures, it
 * would silently suppress the very warning this exists to raise.
 *
 * Loose on purpose: only `name` is required, unknown `type` values pass through
 * as-is (Supabase may add more), and `api_key` may be absent or null — that is
 * exactly what a secret key looks like on the common no-reveal path, and
 * rejecting it would fail key loading for a response that is perfectly valid.
 * Consumers already guard the value before use.
 */
const SupabaseApiKeySchema = z.object({
  name: z.string(),
  api_key: z.string().nullish(),
  type: z.string().nullish(),
});
const SupabaseApiKeysSchema = z.array(SupabaseApiKeySchema);

/** The instance's SSH access, which function deploys, deletes and logs need. */
function withSshOrThrow(instance: SupabaseSelfHostedInstance) {
  if (!instance.ssh) throw new SupabaseFunctionsUnsupportedError();
  return { id: instance.id, ssh: instance.ssh };
}

/**
 * A self-hosted instance's configured keys in the Management API's shape, so key
 * selection treats both backends alike. The service key is withheld unless
 * revealed, as Supabase Cloud does for secret keys.
 */
function selfHostedApiKeys(
  instance: SupabaseSelfHostedInstance,
  reveal: boolean,
): SupabaseApiKey[] {
  const keys: SupabaseApiKey[] = [
    {
      name: "anon",
      type: instance.anonKey.startsWith("sb_publishable_")
        ? "publishable"
        : "legacy",
      api_key: instance.anonKey,
    },
  ];
  if (reveal) {
    keys.push({
      name: "service_role",
      type: instance.serviceKey.startsWith("sb_secret_") ? "secret" : "legacy",
      api_key: instance.serviceKey,
    });
  }
  return keys;
}

/**
 * Fetch a project's API keys.
 *
 * Deliberately not `SupabaseManagementAPI.getProjectApiKeys()`: that helper
 * can't send `reveal`, and without it Supabase redacts the VALUE of every
 * `secret` key while returning the legacy `service_role` JWT in full — so the
 * new-format admin key comes back unusable.
 *
 * `reveal` is opt-in: revealing exposes every secret key on the project and is
 * recorded in the organization's audit log, so only pass it where an admin key
 * is genuinely needed.
 */
export async function getProjectApiKeys({
  projectId,
  organizationSlug,
  reveal = false,
}: {
  projectId: string;
  organizationSlug: string | null;
  reveal?: boolean;
}): Promise<SupabaseApiKey[]> {
  const selfHosted = getSupabaseSelfHostedInstance(projectId);
  if (selfHosted) return selfHostedApiKeys(selfHosted, reveal);

  const supabase = await getSupabaseClient({ organizationSlug });

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/projects/${encodeURIComponent(
      projectId,
    )}/api-keys${reveal ? "?reveal=true" : ""}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
      },
    },
    `Get API keys for ${projectId}`,
  );

  if (response.status !== 200) {
    throw await createResponseError(response, "get project api keys");
  }

  const parsed = SupabaseApiKeysSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new DyadError(
      `Supabase returned an unexpected API-keys response for project ${projectId}: ${parsed.error.message}`,
      DyadErrorKind.External,
    );
  }
  return parsed.data as SupabaseApiKey[];
}

export const SUPABASE_PREVIEW_REGISTRATION_TIMEOUT_MS = 10_000;

/** Append preview callbacks without changing Site URL or other Auth settings. */
export async function ensureSupabaseAuthRedirectUrls({
  projectId,
  organizationSlug,
  redirectUrls,
  signal: callerSignal,
}: {
  projectId: string;
  organizationSlug: string | null;
  redirectUrls: string[];
  signal: AbortSignal;
}): Promise<void> {
  callerSignal.throwIfAborted();
  if (IS_TEST_BUILD) return;

  // Different apps can share one project, even through different credentials.
  // Serialize the whole read/merge/write by project, not by app or organization.
  await abortable(
    withLock(`supabase-auth-redirects:${projectId}`, async () => {
      callerSignal.throwIfAborted();
      // Waiting for another app's project update does not consume this budget.
      const signal = AbortSignal.any([
        callerSignal,
        AbortSignal.timeout(SUPABASE_PREVIEW_REGISTRATION_TIMEOUT_MS),
      ]);
      signal.throwIfAborted();
      const supabase = await abortable(
        getSupabaseClient({ organizationSlug }),
        signal,
      );
      signal.throwIfAborted();
      const url = `https://api.supabase.com/v1/projects/${encodeURIComponent(projectId)}/config/auth`;
      const headers = {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
        "Content-Type": "application/json",
      };
      const response = await abortable(
        fetchWithRetry(url, { headers, signal }, "read Auth redirect URLs"),
        signal,
      );
      if (!response.ok) {
        throw classifyManagementApiError(
          await abortable(
            createResponseError(response, "read Auth redirect URLs"),
            signal,
          ),
          "read Auth redirect URLs",
        );
      }
      const config = z
        .object({ uri_allow_list: z.string().nullable() })
        .safeParse(await abortable(response.json(), signal));
      // Never treat a malformed/partial response as an empty list: that would
      // erase callbacks belonging to production or another linked app.
      if (!config.success) {
        throw new DyadError(
          "Supabase returned an unexpected Auth configuration.",
          DyadErrorKind.External,
        );
      }
      const existing = (config.data.uri_allow_list ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
      const merged = [...new Set([...existing, ...redirectUrls])];
      if (redirectUrls.every((entry) => existing.includes(entry))) return;

      signal.throwIfAborted();
      const updated = await abortable(
        fetchWithRetry(
          url,
          {
            method: "PATCH",
            headers,
            signal,
            body: JSON.stringify({ uri_allow_list: merged.join(",") }),
          },
          "register Auth redirect URLs",
        ),
        signal,
      );
      if (!updated.ok) {
        throw classifyManagementApiError(
          await abortable(
            createResponseError(updated, "register Auth redirect URLs"),
            signal,
          ),
          "register Auth redirect URLs",
        );
      }
    }),
    callerSignal,
  );
}

/**
 * Fetches one page of Edge Function runtime logs, newest first.
 *
 * The API time parameters enclose the requested range in whole minutes.
 * SQL filters to the exact range before applying the page limit.
 */
export async function getSupabaseProjectLogs(
  projectId: string,
  {
    organizationSlug,
    timestampStart,
    timestampEnd,
    limit = SUPABASE_LOGS_PAGE_SIZE,
    signal,
  }: {
    organizationSlug?: string | null;
    /** Inclusive lower bound, epoch ms. */
    timestampStart: number;
    /** Exclusive upper bound, epoch ms. */
    timestampEnd: number;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<SupabaseProjectLogsResponse> {
  if (
    !Number.isSafeInteger(timestampStart) ||
    !Number.isSafeInteger(timestampEnd) ||
    timestampEnd <= timestampStart
  ) {
    throw new DyadError(
      "Supabase log queries need whole millisecond timestamps with the start before the end.",
      DyadErrorKind.Validation,
    );
  }
  const minute = SUPABASE_LOGS_ROUNDING_MS;
  const apiStart = Math.floor(timestampStart / minute) * minute;
  const apiEnd = Math.ceil(timestampEnd / minute) * minute;
  if (apiEnd - apiStart > SUPABASE_LOGS_MAX_WINDOW_MS) {
    throw new DyadError(
      "Supabase log queries cannot span more than 24 hours.",
      DyadErrorKind.Validation,
    );
  }
  // Polled every few seconds, so only the SSH key is decrypted.
  const selfHosted = getSupabaseSelfHostedSshAccess(projectId);
  if (selfHosted) {
    if (!selfHosted.ssh) return { result: [] };
    const logs = await readSupabaseSelfHostedFunctionLogs({
      instance: { id: selfHosted.id, ssh: selfHosted.ssh },
      startMs: timestampStart,
      endMs: timestampEnd,
      limit,
    });
    signal?.throwIfAborted();
    return {
      result: logs.map((entry) => ({
        id: entry.id,
        timestamp: entry.timestamp,
        event_message: entry.message,
        level: entry.level,
      })),
    };
  }
  if (IS_TEST_BUILD) {
    return { result: [] };
  }
  signal?.throwIfAborted();

  const supabase = await getSupabaseClient({ organizationSlug });

  const sqlQuery = `
SELECT
  id,
  timestamp,
  event_message,
  severity_text
FROM logs
WHERE source = 'function_logs'
  AND timestamp >= fromUnixTimestamp64Milli(${timestampStart})
  AND timestamp < fromUnixTimestamp64Milli(${timestampEnd})
ORDER BY timestamp DESC
LIMIT ${Math.max(1, Math.floor(limit))}`;

  const params = new URLSearchParams({
    sql: sqlQuery,
    iso_timestamp_start: new Date(apiStart).toISOString(),
    iso_timestamp_end: new Date(apiEnd).toISOString(),
  });
  const url = `https://api.supabase.com/v1/projects/${encodeURIComponent(projectId)}/analytics/endpoints/logs?${params.toString()}`;

  logger.debug(
    `Fetching Edge Function logs for ${projectId} (${params.get("iso_timestamp_start")} to ${params.get("iso_timestamp_end")})`,
  );

  const response = await fetchWithRetry(
    url,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
      },
      signal,
    },
    `Get Supabase project logs for ${projectId}`,
    { attemptTimeoutMs: SUPABASE_LOGS_ATTEMPT_TIMEOUT_MS, maxRetries: 3 },
  );

  if (response.status !== 200) {
    const errorText = await response.text();
    logger.error(`Failed to fetch logs (${response.status}): ${errorText}`);
    throw classifyManagementApiError(
      new SupabaseManagementAPIError(
        `Failed to fetch logs: ${response.statusText} (${response.status}) - ${errorText}`,
        response,
      ),
      "read this project's Edge Function logs",
    );
  }

  const parsed = SupabaseProjectLogsApiResponseSchema.safeParse(
    await response.json(),
  );
  if (!parsed.success) {
    throw new DyadError(
      `Supabase returned an unexpected logs response for project ${projectId}: ${parsed.error.message}`,
      DyadErrorKind.External,
    );
  }

  const result = (parsed.data.result ?? []).map((logEntry) => {
    const timestamp = parseSupabaseLogTimestamp(logEntry.timestamp);
    if (!Number.isFinite(timestamp)) {
      throw new DyadError(
        `Supabase returned an invalid log timestamp for project ${projectId}`,
        DyadErrorKind.External,
      );
    }

    return {
      id: String(logEntry.id),
      timestamp,
      event_message: logEntry.event_message,
      level: normalizeSupabaseLogLevel(logEntry.severity_text),
    };
  });

  logger.debug(`Received ${result.length} logs`);

  return { result, error: parsed.data.error };
}

export async function executeSupabaseSql({
  supabaseProjectId,
  query,
  organizationSlug,
  signal,
}: {
  supabaseProjectId: string;
  query: string;
  organizationSlug: string | null;
  signal?: AbortSignal;
}): Promise<string> {
  if (IS_TEST_BUILD) {
    return "{}";
  }

  const selfHosted = getSupabaseSelfHostedInstance(supabaseProjectId);
  if (selfHosted) {
    return JSON.stringify(
      await runSupabaseSelfHostedQuery(selfHosted, query, signal),
    );
  }

  const supabase = await getSupabaseClient({ organizationSlug });
  const result = await retryWithRateLimit(
    async () => {
      const { data, response } = await supabase.client.post(
        "/v1/projects/{ref}/database/query",
        {
          params: { path: { ref: supabaseProjectId } },
          body: { query },
          signal,
        },
      );
      if (response.status !== 200 && response.status !== 201)
        throw await createResponseError(response, "run query");
      return data;
    },
    `Execute SQL on ${supabaseProjectId}`,
    { signal },
  );
  return JSON.stringify(result);
}

/**
 * Runs SQL and returns the parsed rows of the last statement, through the
 * Management API for a Cloud project or postgres-meta for a self-hosted one.
 */
export async function runSupabaseQuery({
  supabaseProjectId,
  organizationSlug,
  query,
  description,
}: {
  supabaseProjectId: string;
  organizationSlug: string | null;
  query: string;
  /** Names the request in retry logs. */
  description: string;
}): Promise<unknown> {
  const selfHosted = getSupabaseSelfHostedInstance(supabaseProjectId);
  if (selfHosted) return runSupabaseSelfHostedQuery(selfHosted, query);
  const supabase = await getSupabaseClient({ organizationSlug });
  return retryWithRateLimit(
    () => supabase.runQuery(supabaseProjectId, query),
    description,
  );
}

/**
 * Names of the project's edge function secrets. A self-hosted instance has no
 * secrets API, so it reports none.
 */
export async function listSupabaseSecretNames({
  supabaseProjectId,
  organizationSlug,
}: {
  supabaseProjectId: string;
  organizationSlug: string | null;
}): Promise<string[]> {
  if (isSupabaseSelfHostedProject(supabaseProjectId)) return [];
  const supabase = await getSupabaseClient({ organizationSlug });
  const secrets = await retryWithRateLimit(
    () => supabase.getSecrets(supabaseProjectId),
    `Get secrets for ${supabaseProjectId}`,
  );
  return secrets?.map((secret) => secret.name) ?? [];
}

export async function deleteSupabaseFunction({
  appId,
  supabaseProjectId,
  functionName,
  organizationSlug,
  signal: callerSignal,
  appPath,
  workspaceKey,
}: {
  appId?: number;
  supabaseProjectId: string;
  functionName: string;
  organizationSlug: string | null;
  signal?: AbortSignal;
  /** With `workspaceKey`: the isolated worktree's app folder. */
  appPath?: string;
  /**
   * With `appId`: the coordination key of the isolated worktree the deletion
   * comes from. Like a worktree deploy, it is refused during a recording
   * instead of deferred: the deferred sync reconciles from the app's folder,
   * which still has the function and would redeploy it.
   */
  workspaceKey?: number;
}): Promise<void> {
  assertSupabaseFunctionDeploysSupported(supabaseProjectId);
  if (appId !== undefined) {
    return withSupabaseFunctionDeployment(
      {
        appId,
        supabaseProjectId,
        signal: callerSignal,
        sync: { organizationSlug, functionNames: [functionName] },
        sourceWorkspace:
          workspaceKey === undefined || appPath === undefined
            ? undefined
            : { coordinationKey: workspaceKey, appPath },
      },
      async (context) => {
        context.releaseResources(["repository", "provider"]);
        return deleteSupabaseFunction({
          supabaseProjectId,
          functionName,
          organizationSlug,
          signal: callerSignal,
        });
      },
    );
  }
  logger.info(
    `Deleting Supabase function: ${functionName} from project: ${supabaseProjectId}`,
  );
  callerSignal?.throwIfAborted();
  const selfHosted = getSupabaseSelfHostedInstance(supabaseProjectId);
  if (selfHosted) {
    const { workerLifetimeMs } = await deleteSupabaseSelfHostedFunction({
      instance: withSshOrThrow(selfHosted),
      functionName,
      signal: callerSignal,
    });
    recordSupabaseSelfHostedFunctionDelete({
      projectId: supabaseProjectId,
      functionName,
      workerLifetimeMs,
    });
    return;
  }
  const supabase = await abortable(
    getSupabaseClient({ organizationSlug }),
    deploymentSignal(callerSignal),
  );
  callerSignal?.throwIfAborted();
  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/projects/${encodeURIComponent(supabaseProjectId)}/functions/${encodeURIComponent(functionName)}`,
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
      },
      signal: callerSignal,
    },
    `Delete function ${functionName}`,
    { attemptTimeoutMs: SUPABASE_DEPLOY_REQUEST_TIMEOUT_MS },
  );
  if (!response.ok)
    throw await createResponseError(response, "delete function");
  logger.info(
    `Deleted Supabase function: ${functionName} from project: ${supabaseProjectId}`,
  );
}

export async function listSupabaseFunctions({
  supabaseProjectId,
  organizationSlug,
  signal: callerSignal,
}: {
  supabaseProjectId: string;
  organizationSlug: string | null;
  signal?: AbortSignal;
}): Promise<DeployedFunctionResponse[]> {
  if (IS_TEST_BUILD) {
    return [];
  }

  if (isSupabaseSelfHostedProject(supabaseProjectId)) {
    // Only pruning lists functions, and pruning never runs on a self-hosted
    // instance: its functions directory also holds the router and other
    // apps' functions.
    throw new DyadError(
      "Listing edge functions isn't supported on self-hosted Supabase instances.",
      DyadErrorKind.Precondition,
    );
  }
  logger.info(`Listing Supabase functions for project: ${supabaseProjectId}`);
  callerSignal?.throwIfAborted();
  const supabase = await abortable(
    getSupabaseClient({ organizationSlug }),
    deploymentSignal(callerSignal),
  );
  callerSignal?.throwIfAborted();

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/projects/${supabaseProjectId}/functions`,
    {
      method: "GET",
      signal: callerSignal,
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
      },
    },
    `List Supabase functions for ${supabaseProjectId}`,
    { attemptTimeoutMs: SUPABASE_DEPLOY_REQUEST_TIMEOUT_MS },
  );

  if (response.status !== 200) {
    throw await createResponseError(response, "list functions");
  }

  const functions: DeployedFunctionResponse[] = await response.json();
  logger.info(
    `Found ${functions.length} functions for project: ${supabaseProjectId}`,
  );
  return functions;
}

export interface CreatedSupabaseProjectResponse {
  id: string;
  name: string;
  region: string;
  organizationSlug: string;
  status: string | null;
}

/**
 * Generated and deliberately never surfaced or stored: Dyad reaches projects
 * through the Management API and their API keys, so nothing needs it, and
 * holding a Postgres superuser password would be a liability. Users reset it
 * from the Supabase dashboard for direct access.
 */
function generateDatabasePassword(): string {
  // Base64url of 24 random bytes: 32 chars, no characters Supabase's connection
  // strings would need escaped.
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Creates a project in a connected organization. It comes back `COMING_UP` and
 * its database refuses connections for a minute or two, so the returned status
 * is worth logging even though nothing gates on it yet.
 */
export async function createSupabaseProject({
  name,
  organizationSlug,
  region,
}: {
  name: string;
  organizationSlug: string;
  region: string;
}): Promise<CreatedSupabaseProjectResponse> {
  // Every outbound call in this module is guarded the same way: a test build
  // installs real-looking credentials, so without this the create form would
  // POST to the live API from CI. No E2E drives it yet, which is why the fake
  // id is distinct from the one the project list and connect flow return.
  if (IS_TEST_BUILD) {
    return {
      id: "fake-created-project-id",
      name,
      region,
      organizationSlug,
      status: "ACTIVE_HEALTHY",
    };
  }

  logger.info(
    `Creating Supabase project "${name}" in organization ${organizationSlug} (${region})`,
  );
  const supabase = await getSupabaseClientForOrganization(organizationSlug);

  const response = await fetchWithRetry(
    "https://api.supabase.com/v1/projects",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        organization_id: organizationSlug,
        region,
        db_pass: generateDatabasePassword(),
      }),
    },
    `Create Supabase project ${name}`,
  );

  // Not `SupabaseManagementAPI.createProject()`: it discards the response body
  // on failure, and the body is where Supabase explains the failures users
  // actually hit — project limit reached, quota exhausted, name rejected.
  if (response.status !== 201 && response.status !== 200) {
    throw await createResponseError(response, "create project");
  }

  // A 2xx says Supabase accepted the create, so a real project probably exists
  // whether the body is unreadable or merely missing the ref. Both are marked
  // like the link failure, so callers warn the user rather than inviting them
  // to create another.
  let project:
    | { id?: string; name?: string; region?: string; status?: string }
    | undefined;
  try {
    project = await response.json();
  } catch (error) {
    project = undefined;
    logger.error("Supabase returned an unreadable create response", error);
  }
  if (!project?.id) {
    const unnamed = new DyadError(
      `Supabase created a project but returned no project ref: ${JSON.stringify(project)}`,
      DyadErrorKind.External,
    );
    (unnamed as DyadError & { code: string }).code =
      SUPABASE_PROJECT_CREATED_BUT_UNLINKED;
    throw unnamed;
  }

  logger.info(`Created Supabase project ${project.id} ("${project.name}")`);
  return {
    id: project.id,
    name: project.name ?? name,
    region: project.region ?? region,
    // The slug we sent, not the one echoed back under `organization_id`.
    // Credentials are keyed by slug, so storing a canonical id would make every
    // later call fail with "organization not found" at an authenticated user.
    organizationSlug,
    status: project.status ?? null,
  };
}

export async function listSupabaseBranches({
  supabaseProjectId,
  organizationSlug,
}: {
  supabaseProjectId: string;
  organizationSlug: string | null;
}): Promise<SupabaseProjectBranch[]> {
  if (IS_TEST_BUILD) {
    return [
      {
        id: "default-branch-id",
        name: "Default Branch",
        is_default: true,
        project_ref: "fake-project-id",
        parent_project_ref: "fake-project-id",
      },

      {
        id: "test-branch-id",
        name: "Test Branch",
        is_default: false,
        project_ref: "test-branch-project-id",
        parent_project_ref: "fake-project-id",
      },
    ];
  }

  logger.info(`Listing Supabase branches for project: ${supabaseProjectId}`);
  const supabase = await getSupabaseClient({ organizationSlug });

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/projects/${supabaseProjectId}/branches`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
      },
    },
    `List Supabase branches for ${supabaseProjectId}`,
  );

  if (response.status === 403) {
    // 403 Forbidden means the user doesn't have access to branches (e.g., free tier)
    logger.info(
      `Branches not available for project ${supabaseProjectId} (403 Forbidden - likely free tier)`,
    );
    throw new DyadError(
      "Branches are only supported for Supabase paid customers",
      DyadErrorKind.Precondition,
    );
  }

  if (response.status !== 200) {
    throw await createResponseError(response, "list branches");
  }

  logger.info(`Listed Supabase branches for project: ${supabaseProjectId}`);
  const jsonResponse: SupabaseProjectBranch[] = await response.json();
  return jsonResponse;
}

// ─────────────────────────────────────────────────────────────────────
// Deploy Supabase Functions with shared module support
// ─────────────────────────────────────────────────────────────────────

export async function deploySupabaseFunction({
  appId,
  supabaseProjectId,
  functionName,
  appPath,
  bundleOnly = false,
  organizationSlug,
  snapshot,
  signal,
  workspaceKey,
}: {
  appId?: number;
  supabaseProjectId: string;
  functionName: string;
  appPath: string;
  bundleOnly?: boolean;
  organizationSlug: string | null;
  snapshot?: SupabaseFunctionSnapshot;
  signal?: AbortSignal;
  /**
   * With `appId`: the coordination key of the isolated worktree `appPath`
   * is. The function is captured from `appPath` instead of the app's folder.
   */
  workspaceKey?: number;
}): Promise<DeployedFunctionResponse> {
  assertSupabaseFunctionDeploysSupported(supabaseProjectId);
  if (appId !== undefined) {
    return withSupabaseFunctionDeployment(
      {
        appId,
        supabaseProjectId,
        signal,
        sync: { organizationSlug, functionNames: [functionName] },
        sourceWorkspace:
          workspaceKey === undefined
            ? undefined
            : { coordinationKey: workspaceKey, appPath },
      },
      async (context, currentAppPath) => {
        const captured =
          snapshot ??
          (await captureSupabaseFunction({
            appPath: currentAppPath,
            functionName,
          }));
        context.releaseResources(["repository", "provider"]);
        return deploySupabaseFunction({
          supabaseProjectId,
          functionName,
          appPath: currentAppPath,
          organizationSlug,
          bundleOnly,
          snapshot: captured,
          signal,
        });
      },
    );
  }
  return enqueueSupabaseDeploy(
    supabaseProjectId,
    bundleOnly,
    () =>
      deploySupabaseFunctionUnqueued({
        supabaseProjectId,
        functionName,
        appPath,
        bundleOnly,
        organizationSlug,
        snapshot,
        signal,
      }),
    signal,
  );
}

async function deploySupabaseFunctionUnqueued({
  supabaseProjectId,
  functionName,
  appPath,
  bundleOnly = false,
  organizationSlug,
  snapshot,
  signal,
}: {
  supabaseProjectId: string;
  functionName: string;
  appPath: string;
  bundleOnly?: boolean;
  organizationSlug: string | null;
  snapshot?: SupabaseFunctionSnapshot;
  signal?: AbortSignal;
}): Promise<DeployedFunctionResponse> {
  logger.info(
    `Deploying Supabase function: ${functionName} to project: ${supabaseProjectId}`,
  );

  signal?.throwIfAborted();
  const captured =
    snapshot ?? (await captureSupabaseFunction({ appPath, functionName }));
  signal?.throwIfAborted();
  const { files: filesToUpload, entrypointPath, importMapRelPath } = captured;

  if (IS_TEST_BUILD) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      id: `fake-${functionName}`,
      slug: functionName,
      name: functionName,
      status: "ACTIVE",
      version: 1,
      entrypoint_path: entrypointPath,
      import_map_path: importMapRelPath,
    };
  }

  const selfHosted = getSupabaseSelfHostedInstance(supabaseProjectId);
  if (selfHosted) {
    // Files are written straight into the edge runtime's directory, so the
    // function is live at once and the batch activation step has no work.
    const deployed = await deploySupabaseSelfHostedFunction({
      instance: withSshOrThrow(selfHosted),
      functionName,
      files: await Promise.all(
        filesToUpload
          // The edge runtime does not read a per-function import map.
          .filter((file) => file.relativePath !== importMapRelPath)
          .map(async (file) => ({
            relativePath: file.relativePath,
            content: new Uint8Array(await file.content.arrayBuffer()),
          })),
      ),
      signal,
    });
    recordSupabaseSelfHostedFunctionDeploy({
      projectId: supabaseProjectId,
      functionName,
      ...deployed,
    });
    return {
      id: functionName,
      slug: functionName,
      name: functionName,
      status: "ACTIVE",
      version: 1,
      entrypoint_path: entrypointPath,
    };
  }

  // 5) Prepare multipart form-data
  const supabase = await abortable(
    getSupabaseClient({ organizationSlug }),
    deploymentSignal(signal),
  );
  function buildFormData() {
    const formData = new FormData();

    const metadata = {
      entrypoint_path: entrypointPath,
      name: functionName,
      verify_jwt: false,
      import_map_path: importMapRelPath,
    };

    formData.append("metadata", JSON.stringify(metadata));

    for (const f of filesToUpload) {
      formData.append("file", f.content, f.relativePath);
    }

    return formData;
  }

  // 6) Perform the deploy request
  const deployUrl = `https://api.supabase.com/v1/projects/${encodeURIComponent(
    supabaseProjectId,
  )}/functions/deploy?slug=${encodeURIComponent(functionName)}${bundleOnly ? "&bundleOnly=true" : ""}`;

  const response = await retryWithRateLimit(
    async () => {
      const res = await fetch(deployUrl, {
        method: "POST",
        signal: deploymentSignal(signal),
        headers: {
          Authorization: `Bearer ${(supabase as any).options.accessToken}`,
        },
        // Safer to rebuild form data each time.
        body: buildFormData(),
      });
      if (res.status === 429) {
        throw new RateLimitError(`Rate limited (429): ${res.statusText}`, res);
      }
      return res;
    },
    `Deploy Supabase function ${functionName}`,
    { signal },
  );

  if (response.status !== 201) {
    throw await createResponseError(response, "create function");
  }

  const result = (await response.json()) as DeployedFunctionResponse;

  logger.info(
    `Deployed Supabase function: ${functionName} to project: ${supabaseProjectId}${bundleOnly ? " (bundle only)" : ""}`,
  );

  return result;
}

export async function bulkUpdateFunctions({
  supabaseProjectId,
  functions,
  organizationSlug,
  signal,
}: {
  supabaseProjectId: string;
  functions: DeployedFunctionResponse[];
  organizationSlug: string | null;
  signal?: AbortSignal;
}): Promise<void> {
  return enqueueSupabaseDeploy(
    supabaseProjectId,
    false,
    () =>
      bulkUpdateFunctionsUnqueued({
        supabaseProjectId,
        functions,
        organizationSlug,
        signal,
      }),
    signal,
  );
}

async function bulkUpdateFunctionsUnqueued({
  supabaseProjectId,
  functions,
  organizationSlug,
  signal,
}: {
  supabaseProjectId: string;
  functions: DeployedFunctionResponse[];
  organizationSlug: string | null;
  signal?: AbortSignal;
}): Promise<void> {
  logger.info(
    `Bulk updating ${functions.length} functions for project: ${supabaseProjectId}`,
  );

  if (IS_TEST_BUILD) {
    logger.info(
      `Skipped bulk updating ${functions.length} functions for project: ${supabaseProjectId} during test build`,
    );
    return;
  }
  // Self-hosted deploys are live as soon as their files are written.
  if (isSupabaseSelfHostedProject(supabaseProjectId)) return;

  signal?.throwIfAborted();
  const supabase = await abortable(
    getSupabaseClient({ organizationSlug }),
    deploymentSignal(signal),
  );
  signal?.throwIfAborted();

  const response = await fetchWithRetry(
    `https://api.supabase.com/v1/projects/${encodeURIComponent(supabaseProjectId)}/functions`,
    {
      method: "PUT",
      signal,
      headers: {
        Authorization: `Bearer ${(supabase as any).options.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(functions),
    },
    `Bulk update functions for ${supabaseProjectId}`,
    { attemptTimeoutMs: SUPABASE_DEPLOY_REQUEST_TIMEOUT_MS },
  );

  if (response.status !== 200) {
    throw await createResponseError(response, "bulk update functions");
  }

  logger.info(
    `Successfully bulk updated ${functions.length} functions for project: ${supabaseProjectId}`,
  );
}

// ─────────────────────────────────────────────────────────────────────
// File collection helpers
// ─────────────────────────────────────────────────────────────────────

/** Capture shared bytes once per batch; Blob contents cannot be mutated. */
export async function captureSupabaseSharedFiles(
  appPath: string,
): Promise<readonly SupabaseUploadFile[]> {
  const shared = await getSharedFiles(appPath);
  return Object.freeze(shared.files.map(toUploadFile));
}

function toUploadFile(file: ZipFileEntry): SupabaseUploadFile {
  return Object.freeze({
    relativePath: file.relativePath,
    // Blob copies the bytes; fs.readFile buffers are never SharedArrayBuffer
    // backed, so skip the intermediate Uint8Array copy.
    content: new Blob([file.content as Uint8Array<ArrayBuffer>], {
      type: guessMimeType(file.relativePath),
    }),
  });
}

/** No upload/retry may read the live filesystem after this returns. */
export async function captureSupabaseFunction({
  appPath,
  functionName,
  sharedFiles,
}: {
  appPath: string;
  functionName: string;
  sharedFiles?: readonly SupabaseUploadFile[];
}): Promise<SupabaseFunctionSnapshot> {
  const functionFiles = await collectFunctionFiles({
    functionPath: path.join(appPath, "supabase", "functions", functionName),
    functionName,
  });
  const shared = sharedFiles ?? (await captureSupabaseSharedFiles(appPath));
  const entrypointPath = functionFiles.entrypointPath;
  const importMapRelPath = path.posix.join(
    path.posix.dirname(entrypointPath),
    "import_map.json",
  );
  return Object.freeze({
    entrypointPath,
    importMapRelPath,
    files: Object.freeze([
      ...functionFiles.files.map(toUploadFile),
      ...shared,
      Object.freeze({
        relativePath: importMapRelPath,
        content: new Blob([JSON.stringify({ imports: {} }, null, 2)], {
          type: "application/json",
        }),
      }),
    ]),
  });
}

async function collectFunctionFiles({
  functionPath,
  functionName,
}: {
  functionPath: string;
  functionName: string;
}): Promise<FunctionFilesResult> {
  const normalizedFunctionPath = path.resolve(functionPath);
  const stats = await fsPromises.stat(normalizedFunctionPath);

  let functionDirectory: string | null = null;

  if (stats.isDirectory()) {
    functionDirectory = normalizedFunctionPath;
  }

  if (!functionDirectory) {
    throw new DyadError(
      `Unable to locate directory for Supabase function ${functionName}`,
      DyadErrorKind.NotFound,
    );
  }

  const indexPath = path.join(functionDirectory, "index.ts");

  try {
    await fsPromises.access(indexPath);
  } catch {
    throw new DyadError(
      `Supabase function ${functionName} is missing an index.ts entrypoint`,
      DyadErrorKind.Validation,
    );
  }

  // Prefix function files with functionName so the directory structure allows
  // relative imports like "../_shared/" to resolve correctly
  const statEntries = await listFilesWithStats(functionDirectory, functionName);
  const signature = buildSignature(statEntries);
  const files = await loadZipEntries(statEntries);

  return {
    files,
    signature,
    entrypointPath: path.posix.join(
      functionName,
      toPosixPath(path.relative(functionDirectory, indexPath)),
    ),
    cacheKey: functionDirectory,
  };
}

async function getSharedFiles(appPath: string): Promise<CachedSharedFiles> {
  const sharedDirectory = path.join(
    appPath,
    "supabase",
    "functions",
    "_shared",
  );

  try {
    const sharedStats = await fsPromises.stat(sharedDirectory);
    if (!sharedStats.isDirectory()) {
      return { signature: "", files: [] };
    }
  } catch (error: any) {
    if (error && error.code === "ENOENT") {
      return { signature: "", files: [] };
    }
    throw error;
  }

  const statEntries = await listFilesWithStats(sharedDirectory, "_shared");
  const signature = buildSignature(statEntries);

  const cached = sharedFilesCache.get(sharedDirectory);
  if (cached && cached.signature === signature) {
    return cached;
  }

  const files = await loadZipEntries(statEntries);
  const result = { signature, files };
  sharedFilesCache.set(sharedDirectory, result);
  return result;
}

export async function listFilesWithStats(
  directory: string,
  prefix: string,
): Promise<FileStatEntry[]> {
  const dirents = await fsPromises.readdir(directory, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const entries: FileStatEntry[] = [];

  for (const dirent of dirents) {
    const absolutePath = path.join(directory, dirent.name);
    const relativePath = path.posix.join(prefix, dirent.name);

    if (dirent.isDirectory()) {
      const nestedEntries = await listFilesWithStats(
        absolutePath,
        relativePath,
      );
      entries.push(...nestedEntries);
    } else if (dirent.isFile() || dirent.isSymbolicLink()) {
      const stat = await fsPromises.stat(absolutePath);
      entries.push({
        absolutePath,
        relativePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  }

  return entries;
}

export function buildSignature(entries: FileStatEntry[]): string {
  return entries
    .map(
      (entry) =>
        `${entry.relativePath}:${entry.mtimeMs.toString(16)}:${entry.size.toString(16)}`,
    )
    .sort()
    .join("|");
}

async function loadZipEntries(
  entries: FileStatEntry[],
): Promise<ZipFileEntry[]> {
  const files: ZipFileEntry[] = [];

  for (const entry of entries) {
    const content = await fsPromises.readFile(entry.absolutePath);
    files.push({
      relativePath: toPosixPath(entry.relativePath),
      content,
      date: new Date(entry.mtimeMs),
    });
  }

  return files;
}

// ─────────────────────────────────────────────────────────────────────
// Path helpers (exported for testing)
// ─────────────────────────────────────────────────────────────────────

export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join(path.posix.sep);
}

export function stripSupabaseFunctionsPrefix(
  relativePath: string,
  functionName: string,
): string {
  const normalized = toPosixPath(relativePath).replace(/^\//, "");
  const slugPrefix = `supabase/functions/${functionName}/`;

  if (normalized.startsWith(slugPrefix)) {
    const remainder = normalized.slice(slugPrefix.length);
    return remainder || "index.ts";
  }

  const slugFilePrefix = `supabase/functions/${functionName}`;

  if (normalized.startsWith(slugFilePrefix)) {
    const remainder = normalized.slice(slugFilePrefix.length);
    if (remainder.startsWith("/")) {
      const trimmed = remainder.slice(1);
      return trimmed || "index.ts";
    }
    const combined = `${functionName}${remainder}`;
    return combined || "index.ts";
  }

  const basePrefix = "supabase/functions/";
  if (normalized.startsWith(basePrefix)) {
    const withoutBase = normalized.slice(basePrefix.length);
    return withoutBase || path.posix.basename(normalized);
  }

  return normalized || path.posix.basename(relativePath);
}

function guessMimeType(filePath: string): string {
  if (filePath.endsWith(".json")) return "application/json";
  if (filePath.endsWith(".ts")) return "application/typescript";
  if (filePath.endsWith(".mjs")) return "application/javascript";
  if (filePath.endsWith(".js")) return "application/javascript";
  if (filePath.endsWith(".wasm")) return "application/wasm";
  if (filePath.endsWith(".map")) return "application/json";
  return "application/octet-stream";
}

// ─────────────────────────────────────────────────────────────────────
// Error handling helpers
// ─────────────────────────────────────────────────────────────────────

/**
 * Classify a Management API failure before it crosses the IPC boundary.
 *
 * Existing `DyadError`s pass through with their kind intact. A 401/403 means the
 * organization's token was revoked or no longer has access to the project — an
 * auth/setup problem the user fixes by reconnecting, so it must reach the
 * renderer as `Auth` rather than as an unclassified product exception (see
 * `rules/dyad-errors.md`).
 */
export function classifyManagementApiError(
  error: unknown,
  action: string,
): unknown {
  if (isDyadError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    error instanceof SupabaseManagementAPIError &&
    (error.response.status === 401 || error.response.status === 403)
  ) {
    return new DyadError(
      `Supabase would not authorize Dyad to ${action}. Reconnect your Supabase account in Settings, or check that this organization still has access to the project. Original error: ${message}`,
      DyadErrorKind.Auth,
    );
  }
  return error;
}

async function createResponseError(response: Response, action: string) {
  const errorBody = await safeParseErrorResponseBody(response);

  return new SupabaseManagementAPIError(
    `Failed to ${action}: ${response.statusText} (${response.status})${
      errorBody ? `: ${errorBody.message}` : ""
    }`,
    response,
  );
}

async function safeParseErrorResponseBody(
  response: Response,
): Promise<{ message: string } | undefined> {
  try {
    const body = await response.json();

    if (
      typeof body === "object" &&
      body !== null &&
      "message" in body &&
      typeof body.message === "string"
    ) {
      return { message: body.message };
    }
  } catch {
    return;
  }
}
