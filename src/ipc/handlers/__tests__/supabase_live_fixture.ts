// Helpers for supabase.live.integration.test.ts, which runs Dyad's Supabase
// code against a real project it creates in SUPABASE_ORG_SLUG.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";

import { apps, chats } from "@/db/schema";
import { IS_TEST_BUILD } from "@/ipc/utils/test_utils";
import { executeSupabaseSql } from "@/supabase_admin/supabase_management_client";
import type { TestDb } from "@/testing/test_db";
import {
  deleteLiveSupabaseProject,
  waitForLiveCondition,
} from "./supabase_edge_logs_live_fixture";

const MINUTE = 60_000;

/**
 * Every project the suite creates is named with this. One older than
 * `STALE_PROJECT_AGE_MS` is left over from an interrupted run (a free
 * organization allows only two active projects), and the next run deletes it.
 */
export const LIVE_PROJECT_PREFIX = "dyad-livetest-supabase-";
const STALE_PROJECT_AGE_MS = 3 * 60 * MINUTE;

export function liveSupabaseAccount() {
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  const organizationSlug = process.env.SUPABASE_ORG_SLUG;
  if (!token || !organizationSlug) {
    throw new Error(
      "Set SUPABASE_ACCESS_TOKEN and SUPABASE_ORG_SLUG to run the live Supabase suite.",
    );
  }
  if (IS_TEST_BUILD)
    throw new Error("Unset E2E_TEST_BUILD to use live Supabase.");
  return { token, organizationSlug };
}

/**
 * Credentials in the shape Dyad stores after connecting an organization. The
 * day-long expiry keeps the client from trying to refresh a personal access
 * token, which has no refresh token.
 */
export function organizationSettings(
  organizationSlug: string,
  accessToken: string,
) {
  return {
    organizations: {
      [organizationSlug]: {
        accessToken: { value: accessToken },
        refreshToken: { value: "" },
        tokenTimestamp: Math.floor(Date.now() / 1000),
        expiresIn: 86_400,
      },
    },
  };
}

/**
 * A Management API request made by the suite itself, to set up or check what
 * Dyad did. Never logs the token.
 */
export async function managementRequest(
  token: string,
  apiPath: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return fetch(`https://api.supabase.com${apiPath}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  });
}

export async function managementJson<T>(
  token: string,
  apiPath: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await managementRequest(token, apiPath, init);
  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${apiPath}: HTTP ${response.status} ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
}

/** Fails fast, with a useful message, when the token can't reach the org. */
export async function assertTokenWorks(
  token: string,
  organizationSlug: string,
): Promise<void> {
  const response = await managementRequest(
    token,
    `/v1/organizations/${encodeURIComponent(organizationSlug)}`,
  );
  if (response.status === 401) {
    throw new Error(
      "Supabase rejected SUPABASE_ACCESS_TOKEN (401). Create a new personal access token at https://supabase.com/dashboard/account/tokens.",
    );
  }
  if (!response.ok) {
    throw new Error(
      `Can't read organization ${organizationSlug} with SUPABASE_ACCESS_TOKEN: HTTP ${response.status}`,
    );
  }
}

interface ListedProject {
  id: string;
  name: string;
  created_at: string;
  organization_id?: string;
  organization_slug?: string;
}

/** Deletes this suite's projects that an interrupted run left behind. */
export async function deleteStaleLiveProjects(
  token: string,
  organizationSlug: string,
): Promise<void> {
  const projects = await managementJson<ListedProject[]>(token, "/v1/projects");
  const stale = projects.filter(
    (project) =>
      project.name.startsWith(LIVE_PROJECT_PREFIX) &&
      (project.organization_id === organizationSlug ||
        project.organization_slug === organizationSlug) &&
      Date.now() - Date.parse(project.created_at) > STALE_PROJECT_AGE_MS,
  );
  for (const project of stale) {
    console.info(`Deleting stale live Supabase project ${project.id}`);
    await deleteLiveSupabaseProject(project.id, token);
  }
}

export interface AuthConfig {
  site_url: string | null;
  uri_allow_list: string | null;
}

export function readAuthConfig(
  token: string,
  projectRef: string,
): Promise<AuthConfig> {
  return managementJson<AuthConfig>(
    token,
    `/v1/projects/${encodeURIComponent(projectRef)}/config/auth`,
  );
}

/** The project's redirect allow-list as Dyad splits it. */
export function allowList(config: AuthConfig): string[] {
  return (config.uri_allow_list ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Runs SQL through the Management API and parses the rows it returns. */
export async function sql<Row = Record<string, unknown>>(
  projectRef: string,
  organizationSlug: string,
  query: string,
): Promise<Row[]> {
  return JSON.parse(
    await executeSupabaseSql({
      supabaseProjectId: projectRef,
      organizationSlug,
      query,
    }),
  ) as Row[];
}

function git(appDir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: appDir, encoding: "utf8" }).trim();
}

/** The subject of the last commit to touch a file, and whether it has edits since. */
export function fileGitState(
  appDir: string,
  relativePath: string,
): { lastSubject: string; clean: boolean } {
  return {
    lastSubject: git(appDir, "log", "-1", "--format=%s", "--", relativePath),
    clean: git(appDir, "status", "--porcelain", "--", relativePath) === "",
  };
}

export function commitAll(appDir: string, message: string): void {
  git(appDir, "add", "-A");
  git(appDir, "commit", "-q", "-m", message);
}

export function writeAppFile(
  appDir: string,
  relativePath: string,
  contents: string,
): void {
  const filePath = path.join(appDir, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

/**
 * A committed app in a temp folder, with a chat. Its path is absolute, which
 * `getDyadAppPath` uses as is.
 */
export async function createLiveApp(
  db: TestDb,
  name: string,
): Promise<{ appId: number; chatId: number; appDir: string }> {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), `dyad-${name}-`));
  writeAppFile(appDir, "package.json", JSON.stringify({ name, private: true }));
  git(appDir, "init", "-q", "-b", "main");
  git(appDir, "config", "user.email", "live-test@dyad.test");
  git(appDir, "config", "user.name", "Dyad live test");
  commitAll(appDir, "initial");
  const [app] = await db
    .insert(apps)
    .values({ name, path: appDir })
    .returning();
  const [chat] = await db.insert(chats).values({ appId: app.id }).returning();
  return { appId: app.id, chatId: chat.id, appDir };
}

export async function appRow(
  db: TestDb,
  appId: number,
): Promise<typeof apps.$inferSelect> {
  const row = await db.query.apps.findFirst({ where: eq(apps.id, appId) });
  if (!row) throw new Error(`App ${appId} is missing`);
  return row;
}

/** Signs in through the project's Auth API, as the app would. */
export async function signInWithPassword({
  projectUrl,
  publishableKey,
  email,
  password,
}: {
  projectUrl: string;
  publishableKey: string;
  email: string;
  password: string;
}): Promise<Response> {
  return fetch(`${projectUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: publishableKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(30_000),
  });
}

/** A Data API request made with the app's key, as a signed-in user. */
export async function restAsUser({
  projectUrl,
  publishableKey,
  accessToken,
  resource,
  method = "GET",
  body,
}: {
  projectUrl: string;
  publishableKey: string;
  accessToken: string;
  resource: string;
  method?: string;
  body?: unknown;
}): Promise<unknown> {
  const response = await fetch(`${projectUrl}/rest/v1/${resource}`, {
    method,
    headers: {
      apikey: publishableKey,
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      `${method} /rest/v1/${resource}: HTTP ${response.status} ${await response.text()}`,
    );
  }
  return response.json();
}

/**
 * Waits until a deployed function's response satisfies `matches`. Activation
 * is not instant, so an older version or a 404 can answer first.
 */
export async function waitForFunctionResponse(
  projectRef: string,
  slug: string,
  matches: (status: number, body: string) => boolean,
): Promise<void> {
  const url = `https://${projectRef}.supabase.co/functions/v1/${slug}`;
  await waitForLiveCondition(`Wait for ${url}`, 3 * MINUTE, async () => {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!response) return "a network error";
    const body = await response.text();
    if (!matches(response.status, body))
      return `HTTP ${response.status}: ${body.slice(0, 200)}`;
  });
}
