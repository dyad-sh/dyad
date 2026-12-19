// Helpers shared by the live Neon suites in
// src/ipc/handlers/__tests__/neon_live/ and neon_revert.live.integration.test.tsx.
// They create real Neon projects with the key in DYAD_LIVE_NEON_API_KEY; see
// neon_live_client.ts.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { EndpointType, type Branch } from "@neondatabase/api-client";
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { eq } from "drizzle-orm";

import { apps, chats } from "@/db/schema";
import { getNeonErrorMessage } from "@/neon_admin/neon_errors";
import { readEnvVarsOrEmpty } from "@/ipc/utils/app_env_var_utils";
import { storeDbTimestampAtCurrentVersion } from "@/ipc/utils/neon_timestamp_utils";
import { retryOnLocked } from "@/ipc/utils/retryOnLocked";
import type { HybridChatHarness } from "@/testing/hybrid_chat_harness";

import { liveNeon, liveNeonOrganizationId } from "./neon_live_client";

/** Each live test creates and deletes a Neon project: allow minutes. */
export const LIVE_TEST_TIMEOUT_MS = 600_000;
/** Time for deleting a test's projects, retries included. */
export const LIVE_CLEANUP_TIMEOUT_MS = 300_000;
/**
 * Cleanup stops retrying this long before its hook times out, so a project it
 * can't delete fails the hook by name instead of by a timeout.
 */
const CLEANUP_MARGIN_MS = 30_000;
export const LIVE_PASSWORD = "Password123!x";
/** The origin the suites send Neon Auth requests from, trusted first. */
export const TRUSTED_TEST_ORIGIN = "http://localhost:3999";
/**
 * Every project the suites create is named with this. Projects older than
 * `STALE_PROJECT_AGE_MS` with it are left over from an interrupted run, and the
 * next run deletes them.
 */
export const LIVE_PROJECT_PREFIX = "dyad-livetest-";
const STALE_PROJECT_AGE_MS = 3 * 60 * 60 * 1000;

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function liveProjectName(label: string): string {
  return `${LIVE_PROJECT_PREFIX}${label}-${Date.now()}`;
}

/** Neon can still be finishing a previous operation (423); retry. */
export function setup<T>(operation: () => Promise<T>): Promise<T> {
  return retryOnLocked(operation, "live test setup");
}

/** The HTTP status of a Neon API error, if it has one. */
export function neonStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

/** Waits, for up to `timeoutMs`, until no operation is running on the project. */
export async function waitForOperations(
  projectId: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { data } = await liveNeon.listProjectOperations({ projectId });
    if (
      !data.operations.some((o) =>
        ["running", "scheduling", "cancelling"].includes(o.status),
      )
    ) {
      return;
    }
    if (Date.now() + 1000 > deadline) {
      throw new Error(`Neon operations did not settle for ${projectId}`);
    }
    await sleep(1000);
  }
}

export async function listBranches(projectId: string): Promise<Branch[]> {
  await waitForOperations(projectId);
  return (await liveNeon.listProjectBranches({ projectId })).data.branches;
}

/** Creates a child branch with its own read-write endpoint. */
export async function createChildBranch(
  projectId: string,
  parentId: string,
  name: string,
): Promise<{ branch: Branch; connectionUri: string }> {
  await waitForOperations(projectId);
  const { data } = await setup(() =>
    liveNeon.createProjectBranch(projectId, {
      endpoints: [{ type: EndpointType.ReadWrite }],
      branch: { name, parent_id: parentId },
    }),
  );
  await waitForOperations(projectId);
  return {
    branch: data.branch,
    connectionUri: data.connection_uris![0].connection_uri,
  };
}

export async function connectionUri(
  projectId: string,
  branchId: string,
  { pooled = false }: { pooled?: boolean } = {},
): Promise<string> {
  await waitForOperations(projectId);
  const [{ data: roles }, { data: dbs }] = await Promise.all([
    liveNeon.listProjectBranchRoles(projectId, branchId),
    liveNeon.listProjectBranchDatabases(projectId, branchId),
  ]);
  // The owner role, picked as the app's getBranchRoleName does: Neon doesn't
  // promise the owner comes first in the list.
  const role =
    roles.roles.find((r) => r.name === "neondb_owner") ??
    roles.roles.find((r) => !r.protected) ??
    roles.roles[0];
  const { data } = await liveNeon.getConnectionUri({
    projectId,
    branch_id: branchId,
    database_name: dbs.databases[0].name,
    role_name: role.name,
    pooled,
  });
  return data.uri;
}

/** A Neon serverless SQL function with the driver's default options. */
export type LiveSql = NeonQueryFunction<false, false>;

/** SQL against a branch, as its owner role. */
export async function branchSql(
  projectId: string,
  branchId: string,
): Promise<LiveSql> {
  return neon(await connectionUri(projectId, branchId));
}

/** The Neon endpoint a connection string or endpoint host points at. */
export function endpointIdOf(uriOrHost: string): string {
  const host = uriOrHost.includes("://")
    ? new URL(uriOrHost).hostname
    : uriOrHost;
  return host.split(".")[0].replace(/-pooler$/, "");
}

export async function branchEndpointId(
  projectId: string,
  branchId: string,
): Promise<string> {
  const { data } = await liveNeon.listProjectBranchEndpoints(
    projectId,
    branchId,
  );
  return endpointIdOf(data.endpoints[0].host);
}

export async function neonAuthBaseUrl(
  projectId: string,
  branchId: string,
): Promise<string> {
  const { data } = await liveNeon.getNeonAuth(projectId, branchId);
  if (!data.base_url) {
    throw new Error(`Neon Auth on branch ${branchId} has no base URL`);
  }
  return data.base_url;
}

/** Whether Neon Auth on the branch already trusts `origin`. */
async function isTrustedOrigin(
  projectId: string,
  branchId: string,
  origin: string,
): Promise<boolean> {
  const { data } = await setup(() =>
    liveNeon.listBranchNeonAuthTrustedDomains(projectId, branchId),
  );
  return data.domains.some(({ domain }) => domain === origin);
}

/** Trusts `origin` for Neon Auth on the branch. Already trusted is fine. */
export async function trustOrigin(
  projectId: string,
  branchId: string,
  origin = TRUSTED_TEST_ORIGIN,
): Promise<void> {
  if (await isTrustedOrigin(projectId, branchId, origin)) return;
  try {
    await setup(() =>
      liveNeon.addBranchNeonAuthTrustedDomain(projectId, branchId, {
        domain: origin,
        auth_provider: "better_auth" as never,
      }),
    );
  } catch (error) {
    // Neon answers adding a domain it already has with a bare 400, not a 409:
    // check whether the domain is there now.
    if (!(await isTrustedOrigin(projectId, branchId, origin))) throw error;
  }
}

export interface AuthResponse {
  status: number;
  body: unknown;
}

/**
 * Sends a Neon Auth (Better Auth) email request the way a browser on `origin`
 * would: with that Origin, a cookie, and a callback URL on it. Better Auth
 * checks the callback URL on every request, and the Origin when the request
 * carries cookies, so an untrusted origin is refused.
 */
export async function authRequest({
  baseUrl,
  route,
  email,
  password = LIVE_PASSWORD,
  origin = TRUSTED_TEST_ORIGIN,
}: {
  baseUrl: string;
  route: "sign-up" | "sign-in";
  email: string;
  password?: string;
  origin?: string;
}): Promise<AuthResponse> {
  const response = await fetch(
    `${baseUrl.replace(/\/+$/, "")}/${route}/email`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        cookie: "dyad_live_test=1",
      },
      body: JSON.stringify({
        email,
        password,
        name: email,
        callbackURL: `${origin}/`,
      }),
    },
  );
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON; keep the text.
  }
  return { status: response.status, body };
}

/** Trusts the test origin on the branch, then sends `route` to its Neon Auth. */
export async function authOnBranch(
  projectId: string,
  branchId: string,
  route: "sign-up" | "sign-in",
  email: string,
): Promise<number> {
  await trustOrigin(projectId, branchId);
  const { status } = await authRequest({
    baseUrl: await neonAuthBaseUrl(projectId, branchId),
    route,
    email,
  });
  return status;
}

/** Row counts of the tables in `schema` the connected role can read. */
export async function readableRowCounts(
  sql: LiveSql,
  schema: string,
): Promise<Record<string, number>> {
  const tables = (await sql.query(
    `select c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r', 'p')
        and not c.relispartition
        and has_table_privilege(c.oid, 'SELECT')
      order by 1`,
    [schema],
  )) as { name: string }[];
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const quoted = `"${schema.replace(/"/g, '""')}"."${name.replace(/"/g, '""')}"`;
    const [{ n }] = (await sql.query(
      `select count(*)::int as n from ${quoted}`,
    )) as { n: number }[];
    counts[name] = n;
  }
  return counts;
}

/**
 * Creates and deletes the Neon projects of a suite. A project is forgotten
 * only once deleted, so a transient Neon error is retried and a project that
 * can't be deleted fails the run loudly.
 */
export function liveNeonProjects() {
  const projectIds = new Set<string>();
  return {
    /** Tracks a project created elsewhere, such as by `ipc.neon.createProject`. */
    track(projectId: string): void {
      projectIds.add(projectId);
    },
    /** A project with only its default branch, created through the API. */
    async create(
      label: string,
    ): Promise<{ projectId: string; mainBranch: Branch }> {
      const orgId = await liveNeonOrganizationId();
      const { data } = await setup(() =>
        liveNeon.createProject({
          project: { name: liveProjectName(label), org_id: orgId },
        }),
      );
      projectIds.add(data.project.id);
      await waitForOperations(data.project.id);
      return { projectId: data.project.id, mainBranch: data.branch };
    },
    /** Run it with `LIVE_CLEANUP_TIMEOUT_MS` as its hook's timeout. */
    async deleteAll(): Promise<void> {
      const deadline = Date.now() + LIVE_CLEANUP_TIMEOUT_MS - CLEANUP_MARGIN_MS;
      const failed: string[] = [];
      for (const projectId of projectIds) {
        let deleted = false;
        for (
          let attempt = 0;
          attempt < 5 && !deleted && Date.now() < deadline;
          attempt++
        ) {
          try {
            await waitForOperations(projectId, deadline - Date.now());
            await liveNeon.deleteProject(projectId);
            deleted = true;
          } catch (error) {
            if (neonStatus(error) === 404) {
              deleted = true;
              break;
            }
            console.error(
              `Failed to delete Neon project ${projectId}: ${getNeonErrorMessage(error)}`,
            );
            await sleep(Math.min(5000, Math.max(0, deadline - Date.now())));
          }
        }
        if (!deleted) failed.push(projectId);
      }
      projectIds.clear();
      for (const projectId of failed) projectIds.add(projectId);
      if (failed.length > 0) {
        throw new Error(`Left Neon projects behind: ${failed.join(", ")}`);
      }
    },
  };
}

/** Deletes projects an interrupted earlier run left behind. Never throws. */
export async function deleteStaleLiveProjects(): Promise<void> {
  let projects: { id: string; name: string; created_at: string }[];
  try {
    const { data } = await liveNeon.listProjects({
      org_id: await liveNeonOrganizationId(),
      search: LIVE_PROJECT_PREFIX,
      limit: 400,
    });
    projects = data.projects;
  } catch (error) {
    console.warn(
      `Couldn't list Neon projects left behind by earlier runs: ${getNeonErrorMessage(error)}`,
    );
    return;
  }
  for (const project of projects) {
    if (
      !project.name.startsWith(LIVE_PROJECT_PREFIX) ||
      Date.now() - Date.parse(project.created_at) < STALE_PROJECT_AGE_MS
    ) {
      continue;
    }
    // Retry a transient lock (423) or rate limit. A 404 means another run
    // deleted it first.
    await setup(() => liveNeon.deleteProject(project.id)).catch(
      (error: unknown) => {
        if (neonStatus(error) === 404) return;
        console.warn(
          `Failed to delete stale Neon project ${project.id}: ${getNeonErrorMessage(error)}`,
        );
      },
    );
  }
}

export function git(appDir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: appDir, encoding: "utf8" }).trim();
}

/** Commits a change to the app and returns the new commit's hash. */
export function commit(appDir: string, label: string): string {
  if (!fs.existsSync(path.join(appDir, ".git"))) {
    git(appDir, "init", "-q", "-b", "main");
    git(appDir, "config", "user.email", "test@example.com");
    git(appDir, "config", "user.name", "Test");
  }
  fs.writeFileSync(path.join(appDir, "version.txt"), `${label}\n`);
  git(appDir, "add", "-A");
  git(appDir, "commit", "-q", "-m", label);
  return git(appDir, "rev-parse", "HEAD");
}

/** Records the DB timestamp for HEAD, then waits so later writes are newer. */
export async function snapshotVersion(appId: number): Promise<void> {
  await sleep(3000);
  await storeDbTimestampAtCurrentVersion({ appId });
  await sleep(3000);
}

/** The app's `.env.local`, as a map. */
export async function envOf(appDir: string): Promise<Record<string, string>> {
  const vars = await readEnvVarsOrEmpty({ appPath: appDir });
  return Object.fromEntries(vars.map(({ key, value }) => [key, value]));
}

/** Creates committed Next.js apps in the harness database. */
export function liveNeonApps(harness: HybridChatHarness) {
  const appsRoot = path.dirname(harness.appDir);
  let counter = 0;
  return {
    async create(baseName: string): Promise<{ appId: number; appDir: string }> {
      counter += 1;
      const name = `${baseName}-${counter}-${Date.now()}`;
      const appDir = path.join(appsRoot, name);
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDir, "package.json"),
        JSON.stringify({
          name,
          private: true,
          scripts: { dev: "next dev" },
          dependencies: { next: "^15.0.0", react: "^19.0.0" },
        }),
      );
      fs.writeFileSync(
        path.join(appDir, "next.config.ts"),
        "export default {};\n",
      );
      fs.writeFileSync(path.join(appDir, ".gitignore"), ".env*\n");
      commit(appDir, "initial");
      const [row] = await harness.db
        .insert(apps)
        .values({ name, path: appDir })
        .returning();
      await harness.db.insert(chats).values({ appId: row.id });
      return { appId: row.id, appDir };
    },
    async row(appId: number): Promise<typeof apps.$inferSelect> {
      const row = await harness.db.query.apps.findFirst({
        where: eq(apps.id, appId),
      });
      if (!row) throw new Error(`app ${appId} missing`);
      return row;
    },
  };
}
