// Live checks of Neon test isolation (the Tests panel, recordings and agent
// test runs) against the real Neon API. Dyad's E2E build mocks the Neon client
// and skips cleanup, test accounts and SQL, so these are the only checks of
// what Neon itself does here: who may clear the Neon Auth tables, how Neon
// Auth behaves on a temporary branch, and which origins it trusts.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. Each test creates its own Neon
// project and deletes it afterwards.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { neon } from "@neondatabase/serverless";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("@/neon_admin/neon_management_client", async (importOriginal) => {
  const { withLiveNeonClient } = await import("@/testing/neon_live_client");
  return withLiveNeonClient(await importOriginal());
});

import { testBranchCleanup } from "@/db/schema";
import { isDyadError } from "@/errors/dyad_error";
import { ipc } from "@/ipc/types";
import { prepareIsolatedTestDatabase } from "@/ipc/services/isolated_test_db";
import { createNeonTestAccount } from "@/ipc/utils/neon_test_account";
import {
  createTempTestBranch,
  isTestBranchCleanupOnly,
  markAndDeleteTempTestBranch,
  trackedBranchId,
} from "@/ipc/utils/neon_test_branch";
import { createNeonTestDataCleaner } from "@/ipc/utils/neon_test_data";
import {
  ensureNeonAuth,
  ensureNeonAuthTrustedOrigin,
} from "@/ipc/utils/neon_utils";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import {
  LIVE_NEON_API_KEY,
  liveNeon,
  useNodeNetworking,
} from "@/testing/neon_live_client";
import {
  LIVE_CLEANUP_TIMEOUT_MS,
  LIVE_PASSWORD,
  LIVE_TEST_TIMEOUT_MS,
  authOnBranch,
  authRequest,
  branchSql,
  connectionUri,
  createChildBranch,
  deleteStaleLiveProjects,
  envOf,
  listBranches,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
  neonAuthBaseUrl,
  readableRowCounts,
  setup,
  trustOrigin,
} from "@/testing/neon_live_harness";

useNodeNetworking();

// Neon Auth's own configuration and signing keys: cleanup must keep them.
const NEON_AUTH_SERVICE_TABLES = ["project_config", "jwks"];

describe.skipIf(!LIVE_NEON_API_KEY)(
  "Neon test isolation (live Neon API)",
  () => {
    let harness: HybridChatHarness;
    let liveApps: ReturnType<typeof liveNeonApps>;
    const projects = liveNeonProjects();

    beforeAll(async () => {
      harness = await setupHybridChatHarness({
        electronMock: h,
        settings: { isTestMode: true },
      });
      liveApps = liveNeonApps(harness);
      await deleteStaleLiveProjects();
    }, 120_000);

    afterEach(() => projects.deleteAll(), LIVE_CLEANUP_TIMEOUT_MS);

    afterAll(async () => {
      await harness?.dispose();
    });

    /** An app connected to a new Neon project the way Dyad connects one. */
    async function createNeonApp(label: string) {
      const { appId, appDir } = await liveApps.create(`neon-${label}`);
      const created = await ipc.neon.createProject({
        name: liveProjectName(label),
        appId,
      });
      projects.track(created.id);
      const app = await liveApps.row(appId);
      return {
        appId,
        appDir,
        projectId: created.id,
        developmentBranchId: app.neonDevelopmentBranchId!,
        previewBranchId: app.neonPreviewBranchId!,
      };
    }

    it(
      "clears app data and Neon Auth users from a test branch, and Neon Auth keeps working",
      async () => {
        // Regression for dyad-sh/dyad#5109: the neon_auth role owns the Auth
        // tables, so the app role may delete their rows but not truncate them.
        const { appId, projectId, developmentBranchId, previewBranchId } =
          await createNeonApp("cleanup");
        const { branch, connectionUri: databaseUrl } = await createChildBranch(
          projectId,
          developmentBranchId,
          `dyad-test-${appId}-${randomUUID()}`,
        );
        expect(
          await ensureNeonAuth({ projectId, branchId: branch.id }),
        ).toBeTruthy();
        const sql = neon(databaseUrl);

        // App tables, one referencing Neon Auth's users, a partitioned table, a
        // view, and migration bookkeeping.
        await sql.query(
          `create table profiles (id int generated always as identity primary key, user_id uuid references neon_auth."user"(id) on delete cascade, bio text)`,
        );
        await sql.query(
          `create table posts (id serial primary key, profile_id int not null references profiles(id), title text)`,
        );
        await sql.query(
          `create table events (id int, at date, primary key (id, at)) partition by range (at)`,
        );
        await sql.query(
          `create table events_2025 partition of events for values from ('2025-01-01') to ('2026-01-01')`,
        );
        await sql.query(`create view post_titles as select title from posts`);
        await sql.query(
          `create table "__drizzle_migrations" (id serial primary key, hash text)`,
        );
        await sql.query(
          `insert into "__drizzle_migrations"(hash) values ('0001')`,
        );

        // Users with sessions, as a test run's sign-ups leave them.
        for (const email of ["a@example.com", "b@example.com"]) {
          expect(
            await authOnBranch(projectId, branch.id, "sign-up", email),
          ).toBe(200);
          expect(
            await authOnBranch(projectId, branch.id, "sign-in", email),
          ).toBe(200);
        }
        await sql.query(
          `insert into profiles(user_id, bio) select id, 'hi' from neon_auth."user"`,
        );
        await sql.query(
          `insert into posts(profile_id, title) select id, 'post' from profiles`,
        );
        await sql.query(
          `insert into events select g, date '2025-06-01' from generate_series(1, 50) g`,
        );
        const authBefore = await readableRowCounts(sql, "neon_auth");
        expect(authBefore.user).toBe(2);

        const clear = await createNeonTestDataCleaner({
          databaseUrl,
          projectId,
          branchId: branch.id,
          protectedBranchIds: [developmentBranchId, previewBranchId],
        });
        await clear();
        // Again, as before the next test case: nothing left to clear is fine.
        await clear();

        expect(await readableRowCounts(sql, "public")).toEqual({
          __drizzle_migrations: 1,
          events: 0,
          posts: 0,
          profiles: 0,
        });
        expect(await sql.query(`select * from post_titles`)).toEqual([]);
        // Every Auth table is empty but Neon Auth's own configuration.
        const authAfter = await readableRowCounts(sql, "neon_auth");
        for (const [table, rows] of Object.entries(authAfter)) {
          expect(rows, `neon_auth.${table} after cleanup`).toBe(
            NEON_AUTH_SERVICE_TABLES.includes(table) ? authBefore[table] : 0,
          );
        }
        // Truncated tables restart their IDs.
        expect(
          await sql.query(
            `insert into profiles(bio) values ('next') returning id`,
          ),
        ).toEqual([{ id: 1 }]);

        // The cleared users are gone, and Neon Auth still takes new ones.
        expect(
          await authOnBranch(projectId, branch.id, "sign-in", "a@example.com"),
        ).not.toBe(200);
        expect(
          await authOnBranch(projectId, branch.id, "sign-up", "c@example.com"),
        ).toBe(200);
        expect(
          await authOnBranch(projectId, branch.id, "sign-in", "c@example.com"),
        ).toBe(200);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "lets cleanup run only on the temporary branch's own endpoint, pooled or not",
      async () => {
        const { projectId, mainBranch } =
          await projects.create("cleanup-guard");
        const { branch, connectionUri: directUri } = await createChildBranch(
          projectId,
          mainBranch.id,
          `dyad-test-guard-${randomUUID()}`,
        );
        const pooledUri = await connectionUri(projectId, branch.id, {
          pooled: true,
        });
        // The guard strips this suffix to match the endpoint's host.
        expect(new URL(pooledUri).hostname).toMatch(/^[^.]+-pooler\./);

        for (const databaseUrl of [directUri, pooledUri]) {
          await expect(
            createNeonTestDataCleaner({
              databaseUrl,
              projectId,
              branchId: branch.id,
              protectedBranchIds: [mainBranch.id],
            }),
          ).resolves.toBeTypeOf("function");
        }
        await expect(
          createNeonTestDataCleaner({
            databaseUrl: await connectionUri(projectId, mainBranch.id),
            projectId,
            branchId: branch.id,
            protectedBranchIds: [],
          }),
        ).rejects.toThrow(/outside the temporary Neon branch/);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "cuts a temporary test branch from the active branch, with its data and its own Neon Auth",
      async () => {
        const { appId, projectId, developmentBranchId } =
          await createNeonApp("test-branch");
        const dev = await branchSql(projectId, developmentBranchId);
        await dev.query(`create table notes (body text)`);
        await dev.query(`insert into notes values ('kept')`);

        const branch = await createTempTestBranch(await liveApps.row(appId), {
          cleanupOnly: true,
        });
        const created = (await listBranches(projectId)).find(
          (b) => b.id === branch.branchId,
        );
        expect(created?.name).toMatch(new RegExp(`^dyad-test-${appId}-`));
        expect(created?.parent_id).toBe(developmentBranchId);
        const row = await liveApps.row(appId);
        expect(isTestBranchCleanupOnly(row.neonTestBranchId)).toBe(true);
        expect(trackedBranchId(row.neonTestBranchId!)).toBe(branch.branchId);

        // The development branch's data, copied.
        const test = neon(branch.databaseUrl);
        expect(await test.query(`select body from notes`)).toEqual([
          { body: "kept" },
        ]);

        // Neon Auth of its own: users signing up there stay there.
        expect(branch.neonAuthBaseUrl).toBe(
          await neonAuthBaseUrl(projectId, branch.branchId),
        );
        expect(branch.neonAuthBaseUrl).not.toBe(
          await neonAuthBaseUrl(projectId, developmentBranchId),
        );
        expect(branch.cookieSecret).toBe(row.neonDevelopmentAuthCookieSecret);
        expect(branch.cookieSecret).toBeTruthy();
        await trustOrigin(projectId, branch.branchId);
        expect(
          (
            await authRequest({
              baseUrl: branch.neonAuthBaseUrl!,
              route: "sign-up",
              email: "test-only@example.com",
            })
          ).status,
        ).toBe(200);
        const signedUp = `select count(*)::int as n from neon_auth."user" where email = 'test-only@example.com'`;
        expect(await test.query(signedUp)).toEqual([{ n: 1 }]);
        expect(await dev.query(signedUp)).toEqual([{ n: 0 }]);

        expect(await markAndDeleteTempTestBranch(row, branch.branchId)).toBe(
          true,
        );
        expect((await listBranches(projectId)).map((b) => b.id)).not.toContain(
          branch.branchId,
        );
        expect((await liveApps.row(appId)).neonTestBranchId).toBeNull();
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "creates throwaway test accounts that can sign in, and refuses when Neon Auth requires email verification",
      async () => {
        const { appId, projectId } = await createNeonApp("test-account");
        const branch = await createTempTestBranch(await liveApps.row(appId), {
          cleanupOnly: true,
        });
        const baseUrl = branch.neonAuthBaseUrl!;
        await trustOrigin(projectId, branch.branchId);

        const account = await createNeonTestAccount({
          neonAuthBaseUrl: baseUrl,
          appId,
        });
        expect(
          (
            await authRequest({
              baseUrl,
              route: "sign-in",
              email: account.email,
              password: account.password,
            })
          ).status,
        ).toBe(200);

        await liveNeon.updateNeonAuthEmailAndPasswordConfig(
          projectId,
          branch.branchId,
          {
            require_email_verification: true,
            send_verification_email_on_sign_up: true,
          },
        );
        // Never hand back credentials that can't sign in: either refuse, or the
        // account must work.
        const outcome = await createNeonTestAccount({
          neonAuthBaseUrl: baseUrl,
          appId,
        }).catch((error: unknown) => error);
        if (outcome instanceof Error) {
          expect(isDyadError(outcome)).toBe(true);
          expect(outcome.message).toMatch(
            /requires email verification|rejected the test-account signup/,
          );
        } else {
          const { email, password } = outcome as {
            email: string;
            password: string;
          };
          expect(
            (await authRequest({ baseUrl, route: "sign-in", email, password }))
              .status,
            "the test account Dyad returned can't sign in",
          ).toBe(200);
        }
        expect(
          await markAndDeleteTempTestBranch(
            await liveApps.row(appId),
            branch.branchId,
          ),
        ).toBe(true);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "trusts a local test server's origin for Neon Auth once registered",
      async () => {
        const { projectId, mainBranch } =
          await projects.create("loopback-origin");
        const baseUrl = (await ensureNeonAuth({
          projectId,
          branchId: mainBranch.id,
        }))!;
        expect(baseUrl).toBeTruthy();
        // A new branch's Neon Auth accepts every localhost origin
        // (allow_localhost), which Dyad leaves as it is. Turn it off, so only
        // registration can let the test server's origin in.
        await setup(() =>
          liveNeon.updateNeonAuthAllowLocalhost(projectId, mainBranch.id, {
            allow_localhost: false,
          }),
        );
        const origin = `http://127.0.0.1:${40_000 + Math.floor(Math.random() * 20_000)}`;
        const signUp = (email: string) =>
          authRequest({ baseUrl, route: "sign-up", email, origin });

        expect((await signUp("before@example.com")).status).toBe(403);
        expect(
          await ensureNeonAuthTrustedOrigin({
            projectId,
            branchId: mainBranch.id,
            origin,
          }),
        ).toBe(origin);
        expect((await signUp("after@example.com")).status).toBe(200);
        expect(
          (
            await authRequest({
              baseUrl,
              route: "sign-in",
              email: "after@example.com",
              origin,
            })
          ).status,
        ).toBe(200);
        // Already trusted: nothing to add.
        expect(
          await ensureNeonAuthTrustedOrigin({
            projectId,
            branchId: mainBranch.id,
            origin,
          }),
        ).toBeNull();
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "runs an isolated test run end to end and leaves nothing behind",
      async () => {
        const { appId, appDir, projectId, developmentBranchId } =
          await createNeonApp("full-run");
        const dev = await branchSql(projectId, developmentBranchId);
        await dev.query(
          `create table notes (id serial primary key, body text)`,
        );
        await dev.query(`insert into notes(body) values ('kept')`);
        const realEnv = fs.readFileSync(
          path.join(appDir, ".env.local"),
          "utf8",
        );
        // The copy of the app an E2E run serves, as the Tests panel makes it.
        const sandbox = fs.mkdtempSync(
          path.join(os.tmpdir(), "dyad-neon-live-"),
        );
        fs.cpSync(appDir, sandbox, { recursive: true });
        const output: string[] = [];

        try {
          const prepared = await prepareIsolatedTestDatabase({
            app: await liveApps.row(appId),
            emit: (chunk) => output.push(chunk),
            runtimeMode: "host",
            perTestCase: true,
            appPathOverride: sandbox,
            restartApp: false,
          });
          // The message, so a failure shows why setup failed.
          expect(prepared.infraError?.message).toBeUndefined();
          expect(prepared.isolation.mode).toBe("neon-branch");
          const lifecycle = prepared.testCaseLifecycle!;
          const sandboxEnv = await envOf(sandbox);
          const test = neon(sandboxEnv.DATABASE_URL);
          const [owned] = await harness.db
            .select()
            .from(testBranchCleanup)
            .where(eq(testBranchCleanup.appId, appId));
          expect(owned?.projectId).toBe(projectId);
          // The run's copy points at the temporary branch; the app is untouched.
          expect(sandboxEnv.NEON_AUTH_BASE_URL).toBe(
            await neonAuthBaseUrl(projectId, owned.branchId),
          );
          expect(fs.readFileSync(path.join(appDir, ".env.local"), "utf8")).toBe(
            realEnv,
          );

          // The run's server comes up on a loopback port and is trusted.
          const origin = `http://127.0.0.1:${40_000 + Math.floor(Math.random() * 20_000)}`;
          await prepared.authorizeRuntimeOrigin!(origin);
          const signIn = (credentials: Record<string, string>) =>
            authRequest({
              baseUrl: sandboxEnv.NEON_AUTH_BASE_URL,
              route: "sign-in",
              email: credentials.DYAD_TEST_USER_EMAIL,
              password: credentials.DYAD_TEST_USER_PASSWORD,
              origin,
            });

          // First case: starts empty, signs in with its own account.
          const first = await lifecycle.beforeEach();
          expect(await test.query(`select * from notes`)).toEqual([]);
          expect((await signIn(first)).status).toBe(200);
          await test.query(
            `insert into notes(body) values ('written by a test')`,
          );
          await lifecycle.afterEach();
          expect(await test.query(`select * from notes`)).toEqual([]);

          // Second case: a fresh account; the first one is gone.
          const second = await lifecycle.beforeEach();
          expect(second.DYAD_TEST_USER_EMAIL).not.toBe(
            first.DYAD_TEST_USER_EMAIL,
          );
          expect((await signIn(second)).status).toBe(200);
          expect((await signIn(first)).status).not.toBe(200);
          expect(second.DYAD_TEST_USER_PASSWORD).not.toBe(LIVE_PASSWORD);
          await lifecycle.afterEach();

          expect(await prepared.teardown()).toEqual({
            envRestored: true,
            remoteCleanupCompleted: true,
          });
          expect(
            (await listBranches(projectId)).filter((b) =>
              b.name.startsWith("dyad-test-"),
            ),
          ).toEqual([]);
          expect(
            await harness.db
              .select()
              .from(testBranchCleanup)
              .where(eq(testBranchCleanup.appId, appId)),
          ).toEqual([]);
          // The development branch kept its data.
          expect(await dev.query(`select body from notes`)).toEqual([
            { body: "kept" },
          ]);
        } catch (error) {
          console.error(`Isolation output:\n${output.join("")}`);
          throw error;
        } finally {
          fs.rmSync(sandbox, { recursive: true, force: true });
        }
      },
      LIVE_TEST_TIMEOUT_MS,
    );
  },
);
