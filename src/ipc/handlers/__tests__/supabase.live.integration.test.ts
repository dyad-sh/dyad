// @vitest-environment node
// Live checks of Dyad's Supabase integration against a real project: creating
// and linking it, the keys and context the agent gets, SQL through the agent's
// tools, Edge Function deploys, preview redirect URLs, and the Tests panel's
// temporary users. Dyad's E2E build stubs every one of these calls, so this is
// the only place they meet Supabase. Edge Function logs have their own live
// suite (supabase_edge_logs.live.integration.test.ts).
//
// Skipped unless DYAD_LIVE_SUPABASE=1. Creates one project in SUPABASE_ORG_SLUG
// through Dyad's create flow, shares it across the tests and deletes it at the
// end:
//
//   SUPABASE_ACCESS_TOKEN=... SUPABASE_ORG_SLUG=... npm run test:live:supabase
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getAppPreviewHostname } from "../../../../shared/preview_hostname";
import { apps } from "@/db/schema";
import { registerSupabaseHandlers } from "@/ipc/handlers/supabase_handlers";
import {
  ensureSupabasePreviewRedirects,
  resolveSupabasePreviewTarget,
} from "@/ipc/services/supabase_preview_redirect_service";
import type {
  SupabaseOrganizationInfo,
  SupabaseProject,
} from "@/ipc/types/supabase";
import {
  checkRls,
  createTempTestUser,
  deleteTempTestUser,
  reconcileOrphanTestUsers,
} from "@/ipc/utils/supabase_test_user";
import { executeSqlTool } from "@/pro/main/ipc/handlers/local_agent/tools/execute_sql";
import { getDatabaseTableSchemaTool } from "@/pro/main/ipc/handlers/local_agent/tools/get_database_table_schema";
import { getSupabaseProjectInfoTool } from "@/pro/main/ipc/handlers/local_agent/tools/get_supabase_project_info";
import type { AgentContext } from "@/pro/main/ipc/handlers/local_agent/tools/types";
import {
  getPublishableKey,
  getSupabaseContext,
} from "@/supabase_admin/supabase_context";
import {
  getProjectApiKeys,
  getSupabaseProjectName,
  listSupabaseFunctions,
} from "@/supabase_admin/supabase_management_client";
import type { SupabaseDeployProgress } from "@/supabase_admin/supabase_utils";
import {
  setupHandlerTestHarness,
  type HandlerTestHarness,
} from "@/testing/handler_test_harness";
import {
  deleteLiveSupabaseProject,
  waitForLiveProjectHealthy,
} from "./supabase_edge_logs_live_fixture";
import {
  LIVE_PROJECT_PREFIX,
  allowList,
  appRow,
  assertTokenWorks,
  commitAll,
  createLiveApp,
  deleteStaleLiveProjects,
  fileGitState,
  liveSupabaseAccount,
  managementJson,
  managementRequest,
  organizationSettings,
  readAuthConfig,
  restAsUser,
  signInWithPassword,
  sql,
  waitForFunctionResponse,
  writeAppFile,
} from "./supabase_live_fixture";

const settings = vi.hoisted(() => ({
  readSettings: vi.fn(),
  readEffectiveSettings: vi.fn(),
  writeSettings: vi.fn(),
}));
vi.mock("@/main/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/main/settings")>()),
  ...settings,
}));

const MINUTE = 60_000;
const REGION = "us-east-1";
const CLIENT_PATH = "src/integrations/supabase/client.ts";

describe.runIf(process.env.DYAD_LIVE_SUPABASE === "1")(
  "Supabase integration (live Supabase API)",
  { timeout: 5 * MINUTE },
  () => {
    let harness: HandlerTestHarness;
    let token: string;
    let organizationSlug: string;
    let projectRef: string;
    let projectName: string;
    let appId: number;
    let chatId: number;
    let appDir: string;
    const appDirs: string[] = [];

    beforeAll(async () => {
      ({ token, organizationSlug } = liveSupabaseAccount());
      await assertTokenWorks(token, organizationSlug);
      harness = setupHandlerTestHarness({
        settings: {
          supabase: organizationSettings(organizationSlug, token),
          skipPruneEdgeFunctions: false,
          enableSupabaseWriteSqlMigration: false,
        },
      });
      settings.readSettings.mockImplementation(harness.readSettings);
      settings.readEffectiveSettings.mockImplementation(async () =>
        harness.readSettings(),
      );
      settings.writeSettings.mockImplementation(harness.writeSettings);
      registerSupabaseHandlers();

      await deleteStaleLiveProjects(token, organizationSlug);
      ({ appId, chatId, appDir } = await createLiveApp(
        harness.db,
        "live-supabase",
      ));
      appDirs.push(appDir);

      // Through Dyad's own create flow, which also links the project to the app.
      projectName = `${LIVE_PROJECT_PREFIX}${Date.now()}`;
      const created = await harness.invokeHandler<SupabaseProject>(
        "supabase:create-project",
        { appId, name: projectName, organizationSlug, region: REGION },
      );
      projectRef = created.id;
      console.info(`Live Supabase project ${projectRef}`);
      expect(created).toMatchObject({
        name: projectName,
        region: REGION,
        organizationSlug,
      });
      await waitForLiveProjectHealthy(projectRef, token, 10 * MINUTE);
    }, 15 * MINUTE);

    afterAll(async () => {
      try {
        if (projectRef) await deleteLiveSupabaseProject(projectRef, token);
      } finally {
        harness?.dispose();
        for (const dir of appDirs) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    }, 3 * MINUTE);

    function agentContext(): AgentContext {
      return {
        appId,
        appPath: appDir,
        chatId,
        supabaseProjectId: projectRef,
        supabaseOrganizationSlug: organizationSlug,
        supabaseProviderToolsAvailable: true,
        neonProjectId: null,
        neonActiveBranchId: null,
        onXmlStream: vi.fn(),
        onXmlComplete: vi.fn(),
      } as unknown as AgentContext;
    }

    const projectUrl = () => `https://${projectRef}.supabase.co`;

    describe("projects and keys", () => {
      it("lists the connected organization and the project Dyad created and linked to the app", async () => {
        const organization = await managementJson<{ name: string }>(
          token,
          `/v1/organizations/${encodeURIComponent(organizationSlug)}`,
        );
        const organizations = await harness.invokeHandler<
          SupabaseOrganizationInfo[]
        >("supabase:list-organizations");
        // A failed detail lookup still lists the slug, without the name.
        expect(organizations).toHaveLength(1);
        expect(organizations[0]).toMatchObject({
          organizationSlug,
          name: organization.name,
        });

        const projects = await harness.invokeHandler<SupabaseProject[]>(
          "supabase:list-all-projects",
        );
        expect(projects).toContainEqual({
          id: projectRef,
          name: projectName,
          region: REGION,
          organizationSlug,
        });
        expect(await appRow(harness.db, appId)).toMatchObject({
          supabaseProjectId: projectRef,
          supabaseParentProjectId: null,
          supabaseOrganizationSlug: organizationSlug,
        });
        expect(await getSupabaseProjectName(projectRef, organizationSlug)).toBe(
          projectName,
        );
      });

      it("gives the agent the project's tables, secret names, and a publishable key the project accepts", async () => {
        await sql(
          projectRef,
          organizationSlug,
          "create table public.dyad_live_info (id bigint primary key)",
        );
        // Supabase doesn't list its built-in SUPABASE_* variables as secrets
        // (functions get them anyway), so the test sets one of its own.
        const addedSecret = await managementRequest(
          token,
          `/v1/projects/${encodeURIComponent(projectRef)}/secrets`,
          {
            method: "POST",
            body: [{ name: "DYAD_LIVE_SECRET", value: randomUUID() }],
          },
        );
        expect(addedSecret.ok).toBe(true);
        const publishableKey = await getPublishableKey({
          projectId: projectRef,
          organizationSlug,
        });
        expect(publishableKey).toMatch(/^sb_publishable_/);

        const info = await getSupabaseProjectInfoTool.execute(
          {},
          agentContext(),
        );
        expect(info).toContain(`## Project ID\n${projectRef}\n`);
        expect(info).toContain(`## Publishable Key\n${publishableKey}\n`);
        expect(listedIn(info, "Table Names")).toContain("dyad_live_info");
        expect(listedIn(info, "Secret Names")).toEqual(["DYAD_LIVE_SECRET"]);

        // What build mode puts in the system prompt.
        const context = await getSupabaseContext({
          supabaseProjectId: projectRef,
          organizationSlug,
        });
        expect(context).toContain(publishableKey);
        expect(context).toContain("dyad_live_info");
        expect(context).toContain('["DYAD_LIVE_SECRET"]');

        // The key Dyad writes into the app works against the project, and the
        // check can fail: a key the project never issued is refused.
        expect((await authSettings(publishableKey)).status).toBe(200);
        expect(
          (await authSettings(`sb_publishable_${"x".repeat(31)}`)).ok,
        ).toBe(false);
      });

      it("switches an app off the project's legacy anon key, and commits the change", async (ctx) => {
        const keys = await getProjectApiKeys({
          projectId: projectRef,
          organizationSlug,
        });
        const legacyKey = keys.find(
          (key) => key.name === "anon" && key.type === "legacy",
        )?.api_key;
        if (!legacyKey) {
          ctx.skip("this project has no legacy anon key to switch from");
          return;
        }
        const publishableKey = await getPublishableKey({
          projectId: projectRef,
          organizationSlug,
        });
        writeAppFile(appDir, CLIENT_PATH, generatedClient(legacyKey));
        commitAll(appDir, "add the generated Supabase client");

        expect(
          await harness.invokeHandler("supabase:detect-legacy-app-key", {
            appId,
          }),
        ).toEqual({ hasLegacyKey: true });
        expect(
          await harness.invokeHandler(
            "supabase:switch-app-to-publishable-key",
            {
              appId,
            },
          ),
        ).toEqual({ outcome: "switched" });
        expect(fs.readFileSync(path.join(appDir, CLIENT_PATH), "utf8")).toBe(
          generatedClient(publishableKey),
        );
        expect(fileGitState(appDir, CLIENT_PATH)).toEqual({
          lastSubject: "switch Supabase client to publishable API key",
          clean: true,
        });

        expect(
          await harness.invokeHandler("supabase:detect-legacy-app-key", {
            appId,
          }),
        ).toEqual({ hasLegacyKey: false });
        expect(
          await harness.invokeHandler(
            "supabase:switch-app-to-publishable-key",
            {
              appId,
            },
          ),
        ).toEqual({ outcome: "already-current" });
      });
    });

    describe("SQL through the agent's tools", () => {
      it("creates a table with execute_sql, records the migration, and reads the table back", async () => {
        const createTable =
          "create table public.dyad_live_tool_notes (id bigint generated always as identity primary key, body text not null)";
        harness.writeSettings({ enableSupabaseWriteSqlMigration: true });
        try {
          expect(
            await executeSqlTool.execute(
              { query: createTable, description: "create tool notes" },
              agentContext(),
            ),
          ).toMatch(
            /^Successfully executed SQL query and wrote a migration file\./,
          );
        } finally {
          harness.writeSettings({ enableSupabaseWriteSqlMigration: false });
        }
        expect(
          fs.readFileSync(
            path.join(appDir, "supabase/migrations/0000_create_tool_notes.sql"),
            "utf8",
          ),
        ).toBe(createTable);

        for (const query of [
          "alter table public.dyad_live_tool_notes enable row level security",
          "create policy read_tool_notes on public.dyad_live_tool_notes for select to authenticated using (true)",
          "insert into public.dyad_live_tool_notes (body) values ('first'), ('second')",
        ]) {
          expect(
            await executeSqlTool.execute({ query }, agentContext()),
          ).toMatch(/^Successfully executed SQL query\./);
        }
        const selected = await executeSqlTool.execute(
          { query: "select body from public.dyad_live_tool_notes order by id" },
          agentContext(),
        );
        expect(sqlResultOf(selected)).toEqual([
          { body: "first" },
          { body: "second" },
        ]);

        const schema = await getDatabaseTableSchemaTool.execute(
          { tableName: "dyad_live_tool_notes" },
          agentContext(),
        );
        expect(schema).toContain(
          'CREATE TABLE "public"."dyad_live_tool_notes" (',
        );
        // Postgres reports the column's collation too.
        expect(schema).toMatch(/\t"body" text\b[^\n]* NOT NULL\n/);
        expect(schema).toContain(
          'CREATE POLICY "read_tool_notes" ON "public"."dyad_live_tool_notes"',
        );
        expect(schema).toContain(
          'ALTER TABLE "public"."dyad_live_tool_notes" ENABLE ROW LEVEL SECURITY;',
        );
        expect(
          await getDatabaseTableSchemaTool.execute({}, agentContext()),
        ).toContain('CREATE TABLE "public"."dyad_live_tool_notes" (');
      });

      it("passes Postgres's error for bad SQL on to the agent", async () => {
        await expect(
          executeSqlTool.execute(
            { query: "select * from public.dyad_live_missing" },
            agentContext(),
          ),
        ).rejects.toThrow(
          /relation "public\.dyad_live_missing" does not exist/,
        );
      });
    });

    describe("Edge Functions", { timeout: 10 * MINUTE }, () => {
      // Sorted, as deployedSlugs() returns them.
      const FUNCTIONS = ["goodbye", "hello"];

      /** Both functions import the greeting from one shared module. */
      function writeFunctions(greeting: string) {
        writeAppFile(
          appDir,
          "supabase/functions/_shared/greeting.ts",
          `export const GREETING = ${JSON.stringify(greeting)};\n`,
        );
        for (const name of FUNCTIONS) {
          writeAppFile(
            appDir,
            `supabase/functions/${name}/index.ts`,
            functionSource(name),
          );
        }
      }

      async function redeployAll() {
        const progress: SupabaseDeployProgress[] = [];
        const sender = {
          isDestroyed: () => false,
          send: (channel: string, payload: SupabaseDeployProgress) => {
            if (channel === "supabase:redeploy-progress")
              progress.push(payload);
          },
        };
        const result = await harness.invokeHandler<{
          functionCount: number;
          prunedFunctionNames: string[];
          errors: string[];
        }>(
          "supabase:redeploy-all-functions",
          { appId, operationId: randomUUID() },
          { sender },
        );
        return { result, progress };
      }

      async function deployedSlugs() {
        const functions = await listSupabaseFunctions({
          supabaseProjectId: projectRef,
          organizationSlug,
        });
        return functions.map((fn) => fn.slug).sort();
      }

      function waitForGreeting(name: string, greeting: string) {
        const expected = JSON.stringify({
          name,
          greeting,
          supabaseUrl: projectUrl(),
        });
        return waitForFunctionResponse(projectRef, name, (status, body) => {
          if (status !== 200) return false;
          try {
            return JSON.stringify(JSON.parse(body)) === expected;
          } catch {
            return false;
          }
        });
      }

      it("deploys every function with the shared module it imports, and each one runs", async () => {
        writeFunctions("hello v1");
        const { result, progress } = await redeployAll();
        expect(result).toEqual({
          functionCount: 2,
          prunedFunctionNames: [],
          errors: [],
        });
        expect(progress.at(-1)).toMatchObject({
          phase: "finished",
          total: 2,
          succeeded: 2,
          failed: 0,
        });
        expect(await deployedSlugs()).toEqual(FUNCTIONS);
        // Deployed without JWT verification, so a plain GET reaches them, and
        // Supabase's own secrets reach their environment.
        for (const name of FUNCTIONS) {
          await waitForGreeting(name, "hello v1");
        }
      });

      it("redeploys a change to the shared module into every function", async () => {
        writeFunctions("hello v2");
        expect((await redeployAll()).result).toEqual({
          functionCount: 2,
          prunedFunctionNames: [],
          errors: [],
        });
        for (const name of FUNCTIONS) {
          await waitForGreeting(name, "hello v2");
        }
      });

      it("keeps a function removed from the app while pruning is off, and deletes it once pruning is on", async () => {
        writeFunctions("hello v3");
        expect((await redeployAll()).result.errors).toEqual([]);
        fs.rmSync(path.join(appDir, "supabase/functions/goodbye"), {
          recursive: true,
          force: true,
        });

        harness.writeSettings({ skipPruneEdgeFunctions: true });
        try {
          expect((await redeployAll()).result).toEqual({
            functionCount: 1,
            prunedFunctionNames: [],
            errors: [],
          });
        } finally {
          harness.writeSettings({ skipPruneEdgeFunctions: false });
        }
        expect(await deployedSlugs()).toEqual(FUNCTIONS);

        expect((await redeployAll()).result).toEqual({
          functionCount: 1,
          prunedFunctionNames: ["goodbye"],
          errors: [],
        });
        expect(await deployedSlugs()).toEqual(["hello"]);
        await waitForFunctionResponse(
          projectRef,
          "goodbye",
          (status) => status === 404,
        );
      });
    });

    describe("Auth redirect URLs and test users", () => {
      let publishableKey: string;

      beforeAll(async () => {
        publishableKey = await getPublishableKey({
          projectId: projectRef,
          organizationSlug,
        });
        // A table scoped to its owner by RLS, with no foreign key to
        // auth.users, so only Dyad's cleanup removes a test user's rows.
        for (const query of [
          "create table public.dyad_live_notes (id bigint generated always as identity primary key, user_id uuid not null default auth.uid(), body text not null)",
          "alter table public.dyad_live_notes enable row level security",
          "create policy own_notes on public.dyad_live_notes for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)",
          "grant select, insert, update, delete on public.dyad_live_notes to authenticated",
          "create table public.dyad_live_open (id bigint primary key)",
        ]) {
          await sql(projectRef, organizationSlug, query);
        }
      }, 2 * MINUTE);

      async function authUserCount(userId: string) {
        return sql(
          projectRef,
          organizationSlug,
          `select count(*)::int as users from auth.users where id = '${userId}'`,
        );
      }

      it("adds each preview's redirect URLs once, keeping the Site URL and the project's other entries", async () => {
        const productionCallback =
          "https://dyad-live.example.com/auth/callback";
        await managementJson(
          token,
          `/v1/projects/${encodeURIComponent(projectRef)}/config/auth`,
          { method: "PATCH", body: { uri_allow_list: productionCallback } },
        );
        const before = await readAuthConfig(token, projectRef);
        const target = await resolveSupabasePreviewTarget(appId);
        expect(target).toEqual({ projectId: projectRef, organizationSlug });
        const register = (forAppId: number, origin: string) =>
          ensureSupabasePreviewRedirects({
            appId: forAppId,
            origin,
            target: target!,
            signal: AbortSignal.timeout(MINUTE),
          });

        const origin = `http://${getAppPreviewHostname(appId)}:32100`;
        await register(appId, origin);
        await register(appId, origin);
        const after = await readAuthConfig(token, projectRef);
        expect(allowList(after)).toEqual([
          productionCallback,
          origin,
          `${origin}/**`,
        ]);
        expect(after.site_url).toBe(before.site_url);

        // Two apps on the same project start previews at the same time.
        const second = await createLiveApp(harness.db, "live-supabase-second");
        appDirs.push(second.appDir);
        await harness.db
          .update(apps)
          .set({
            supabaseProjectId: projectRef,
            supabaseOrganizationSlug: organizationSlug,
          })
          .where(eq(apps.id, second.appId));
        const restarted = `http://${getAppPreviewHostname(appId)}:32101`;
        const secondOrigin = `http://${getAppPreviewHostname(second.appId)}:32102`;
        await Promise.all([
          register(appId, restarted),
          register(second.appId, secondOrigin),
        ]);
        const both = allowList(await readAuthConfig(token, projectRef));
        expect([...both].sort()).toEqual(
          [
            productionCallback,
            origin,
            `${origin}/**`,
            restarted,
            `${restarted}/**`,
            secondOrigin,
            `${secondOrigin}/**`,
          ].sort(),
        );
      });

      it("reports the public tables without row-level security", async () => {
        const result = await checkRls({
          projectId: projectRef,
          organizationSlug,
        });
        expect(result.unverified).toBeUndefined();
        expect(result.tablesWithoutRls).toContain("dyad_live_open");
        expect(result.tablesWithoutRls).not.toContain("dyad_live_notes");
      });

      it("creates a test user who signs in and sees only their own rows, then deletes the user and those rows", async () => {
        const otherUserId = randomUUID();
        await sql(
          projectRef,
          organizationSlug,
          `insert into public.dyad_live_notes (user_id, body) values ('${otherUserId}', 'not the test user''s')`,
        );

        const user = await createTempTestUser(await appRow(harness.db, appId));
        expect(user.projectUrl).toBe(projectUrl());
        expect((await appRow(harness.db, appId)).supabaseTestUserId).toBe(
          user.userId,
        );

        const signedIn = await signInWithPassword({
          projectUrl: user.projectUrl,
          publishableKey,
          email: user.email,
          password: user.password,
        });
        expect(signedIn.status).toBe(200);
        const session = (await signedIn.json()) as {
          access_token: string;
          user: { id: string };
        };
        expect(session.user.id).toBe(user.userId);
        const asUser = (resource: string, method?: string, body?: unknown) =>
          restAsUser({
            projectUrl: user.projectUrl,
            publishableKey,
            accessToken: session.access_token,
            resource,
            method,
            body,
          });
        expect(
          await asUser("dyad_live_notes", "POST", { body: "the test user's" }),
        ).toEqual([
          expect.objectContaining({
            user_id: user.userId,
            body: "the test user's",
          }),
        ]);
        expect(await asUser("dyad_live_notes?select=user_id,body")).toEqual([
          { user_id: user.userId, body: "the test user's" },
        ]);

        expect(
          await deleteTempTestUser(await appRow(harness.db, appId), {
            throwOnError: true,
          }),
        ).toBe(true);
        expect((await appRow(harness.db, appId)).supabaseTestUserId).toBeNull();
        expect(await authUserCount(user.userId)).toEqual([{ users: 0 }]);
        expect(
          await sql(
            projectRef,
            organizationSlug,
            "select user_id, body from public.dyad_live_notes order by id",
          ),
        ).toEqual([{ user_id: otherUserId, body: "not the test user's" }]);
        const again = await signInWithPassword({
          projectUrl: user.projectUrl,
          publishableKey,
          email: user.email,
          password: user.password,
        });
        expect(again.ok).toBe(false);
      });

      it("deletes a test user a crashed run left behind when Dyad next starts", async () => {
        const user = await createTempTestUser(await appRow(harness.db, appId));
        expect(await authUserCount(user.userId)).toEqual([{ users: 1 }]);

        await reconcileOrphanTestUsers();
        expect((await appRow(harness.db, appId)).supabaseTestUserId).toBeNull();
        expect(await authUserCount(user.userId)).toEqual([{ users: 0 }]);
      });
    });

    function authSettings(apiKey: string) {
      return fetch(`${projectUrl()}/auth/v1/settings`, {
        headers: { apikey: apiKey },
        signal: AbortSignal.timeout(30_000),
      });
    }

    function generatedClient(key: string) {
      // The shape getSupabaseClientCode generates.
      return `import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = "${projectUrl()}";
const SUPABASE_PUBLISHABLE_KEY = "${key}";

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
`;
    }
  },
);

/** The JSON list under a `## <heading>` line of the project info. */
function listedIn(info: string, heading: string): string[] {
  const after = info.split(`## ${heading}\n`)[1];
  if (after === undefined) throw new Error(`No "${heading}" in:\n${info}`);
  return JSON.parse(after.split("\n")[0]);
}

/** The rows execute_sql returned, after its success line. */
function sqlResultOf(result: string): unknown {
  const [, rows] = result.split("SQL result:\n");
  if (rows === undefined) throw new Error(`No SQL result in: ${result}`);
  return JSON.parse(rows);
}

function functionSource(name: string): string {
  return `import { GREETING } from "../_shared/greeting.ts";

Deno.serve(() =>
  Response.json({
    name: ${JSON.stringify(name)},
    greeting: GREETING,
    supabaseUrl: Deno.env.get("SUPABASE_URL"),
  }),
);
`;
}
