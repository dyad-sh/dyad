// Live checks of connecting apps to Neon projects: creating one, linking one
// the user made in Neon, and reading and listing projects. Dyad's E2E build
// mocks the Neon client, so these are the only checks that what Dyad writes
// into an app's .env.local works against Neon, and that Dyad still reads
// Neon's projects, branches and errors correctly.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. Each test creates its own Neon
// project and deletes it afterwards.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
import { neon } from "@neondatabase/serverless";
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

import { ipc } from "@/ipc/types";
import { NEON_PROJECT_NOT_FOUND_MESSAGE } from "@/shared/neon_auth";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import {
  LIVE_NEON_API_KEY,
  liveNeon,
  liveNeonOrganizationId,
  useNodeNetworking,
} from "@/testing/neon_live_client";
import {
  LIVE_CLEANUP_TIMEOUT_MS,
  LIVE_TEST_TIMEOUT_MS,
  authOnBranch,
  authRequest,
  branchEndpointId,
  createChildBranch,
  deleteStaleLiveProjects,
  endpointIdOf,
  envOf,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
  neonAuthBaseUrl,
  setup,
  trustOrigin,
  waitForOperations,
} from "@/testing/neon_live_harness";

useNodeNetworking();

describe.skipIf(!LIVE_NEON_API_KEY)("Neon projects (live Neon API)", () => {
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

  it(
    "creates a project whose .env.local reaches the development database and its Neon Auth",
    async () => {
      const { appId, appDir } = await liveApps.create("neon-create");
      const created = await ipc.neon.createProject({
        name: liveProjectName("create"),
        appId,
      });
      projects.track(created.id);
      const projectId = created.id;
      expect(created.warning).toBeUndefined();

      const app = await liveApps.row(appId);
      const developmentBranchId = app.neonDevelopmentBranchId!;
      const previewBranchId = app.neonPreviewBranchId!;
      expect(created.branchId).toBe(developmentBranchId);
      expect(app.neonActiveBranchId).toBe(developmentBranchId);
      const mainBranchId = (
        await liveNeon.listProjectBranches({ projectId })
      ).data.branches.find((b) => b.default)!.id;

      // The app works against development, never production.
      const env = await envOf(appDir);
      const developmentEndpoint = await branchEndpointId(
        projectId,
        developmentBranchId,
      );
      expect(endpointIdOf(created.connectionString)).toBe(developmentEndpoint);
      expect(endpointIdOf(env.DATABASE_URL)).toBe(developmentEndpoint);
      expect(env.POSTGRES_URL).toBe(env.DATABASE_URL);
      expect(env.NEON_AUTH_BASE_URL).toBe(
        await neonAuthBaseUrl(projectId, developmentBranchId),
      );
      expect(env.NEON_AUTH_COOKIE_SECRET).toBe(
        app.neonDevelopmentAuthCookieSecret,
      );
      expect(env.NEON_AUTH_COOKIE_SECRET).toBeTruthy();

      // The connection string Dyad wrote can create the app's tables.
      const sql = neon(env.DATABASE_URL);
      await sql.query(`create table todos (id serial primary key, title text)`);
      await sql.query(`insert into todos(title) values ('first')`);
      expect(await sql.query(`select title from todos`)).toEqual([
        { title: "first" },
      ]);

      // Neon Auth works on every branch Dyad made, each with its own users.
      for (const [branch, branchId] of [
        ["main", mainBranchId],
        ["development", developmentBranchId],
        ["preview", previewBranchId],
      ] as const) {
        const email = `${branch}@example.com`;
        expect(
          await authOnBranch(projectId, branchId, "sign-up", email),
          `sign-up on ${branch}`,
        ).toBe(200);
        expect(
          await authOnBranch(projectId, branchId, "sign-in", email),
          `sign-in on ${branch}`,
        ).toBe(200);
      }
      expect(
        await authOnBranch(
          projectId,
          mainBranchId,
          "sign-in",
          "development@example.com",
        ),
        "a development user signed in to production",
      ).not.toBe(200);
    },
    LIVE_TEST_TIMEOUT_MS,
  );

  it(
    "links a project made in Neon, and its development branch gets working Neon Auth",
    async () => {
      // What a user sets up in the Neon console: Neon Auth on the default
      // branch, and development and preview branches below it.
      const { projectId, mainBranch } = await projects.create("link");
      await setup(() =>
        liveNeon.createNeonAuth(projectId, mainBranch.id, {
          auth_provider: "better_auth" as never,
        }),
      );
      await waitForOperations(projectId);
      const { branch: development } = await createChildBranch(
        projectId,
        mainBranch.id,
        "development",
      );
      const { branch: preview } = await createChildBranch(
        projectId,
        development.id,
        "preview",
      );

      const { appId, appDir } = await liveApps.create("neon-link");
      const linked = await ipc.neon.setAppProject({ appId, projectId });
      expect(linked.success).toBe(true);
      expect(linked.warning).toBeUndefined();

      const app = await liveApps.row(appId);
      expect(app.neonProjectId).toBe(projectId);
      expect(app.neonDevelopmentBranchId).toBe(development.id);
      expect(app.neonPreviewBranchId).toBe(preview.id);
      expect(app.neonActiveBranchId).toBe(development.id);

      const env = await envOf(appDir);
      expect(endpointIdOf(env.DATABASE_URL)).toBe(
        await branchEndpointId(projectId, development.id),
      );
      expect(env.NEON_AUTH_BASE_URL).toBe(
        await neonAuthBaseUrl(projectId, development.id),
      );
      expect(env.NEON_AUTH_BASE_URL).not.toBe(
        await neonAuthBaseUrl(projectId, mainBranch.id),
      );
      expect(env.NEON_AUTH_COOKIE_SECRET).toBe(
        app.neonDevelopmentAuthCookieSecret,
      );

      await trustOrigin(projectId, development.id);
      for (const route of ["sign-up", "sign-in"] as const) {
        expect(
          (
            await authRequest({
              baseUrl: env.NEON_AUTH_BASE_URL,
              route,
              email: "linked@example.com",
            })
          ).status,
          route,
        ).toBe(200);
      }
    },
    LIVE_TEST_TIMEOUT_MS,
  );

  it(
    "reads and lists projects with their branches, and reports a deleted project as not found",
    async () => {
      const { appId } = await liveApps.create("neon-get");
      const created = await ipc.neon.createProject({
        name: liveProjectName("get"),
        appId,
      });
      projects.track(created.id);
      const projectId = created.id;
      const app = await liveApps.row(appId);
      // A branch Dyad didn't make, as a user restoring in the console leaves.
      await waitForOperations(projectId);
      const { data: extra } = await setup(() =>
        liveNeon.createProjectBranch(projectId, {
          branch: {
            name: "restored-copy",
            parent_id: app.neonDevelopmentBranchId!,
          },
        }),
      );
      await waitForOperations(projectId);

      const listed = await ipc.neon.listProjects();
      expect(
        listed.projects.map((p) => p.id),
        "the new project is missing from the list (more than 100 projects in the organization?)",
      ).toContain(projectId);
      const listedProject = listed.projects.find((p) => p.id === projectId)!;
      expect(listedProject.regionId).toBeTruthy();
      expect(Number.isNaN(Date.parse(listedProject.createdAt))).toBe(false);

      const info = await ipc.neon.getProject({ appId });
      expect(info.projectId).toBe(projectId);
      expect(info.projectName).toBe(created.name);
      expect(info.orgId).toBe(await liveNeonOrganizationId());
      const byId = new Map(info.branches.map((b) => [b.branchId, b]));
      expect(info.branches).toHaveLength(4);
      const production = info.branches.find((b) => b.type === "production");
      expect(production?.parentBranchId ?? null).toBeNull();
      expect(byId.get(app.neonDevelopmentBranchId!)?.type).toBe("development");
      expect(byId.get(app.neonPreviewBranchId!)).toMatchObject({
        type: "preview",
        branchName: "preview",
        parentBranchId: app.neonDevelopmentBranchId,
        parentBranchName: "development",
      });
      expect(byId.get(extra.branch.id)).toMatchObject({
        type: "snapshot",
        branchName: "restored-copy",
        parentBranchName: "development",
      });
      for (const branch of info.branches) {
        expect(
          Number.isNaN(Date.parse(branch.lastUpdated)),
          `${branch.branchName}'s lastUpdated`,
        ).toBe(false);
      }

      // Deleted in the Neon console: Dyad says so instead of a raw error.
      await liveNeon.deleteProject(projectId);
      await expect(ipc.neon.getProject({ appId })).rejects.toThrow(
        NEON_PROJECT_NOT_FOUND_MESSAGE,
      );
      await vi.waitFor(
        async () =>
          expect(
            (await ipc.neon.listProjects()).projects.map((p) => p.id),
          ).not.toContain(projectId),
        { timeout: 60_000, interval: 2000 },
      );
    },
    LIVE_TEST_TIMEOUT_MS,
  );
});
