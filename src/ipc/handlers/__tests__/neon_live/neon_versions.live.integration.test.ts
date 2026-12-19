// Live checks of viewing and restoring earlier versions of a Neon app. Viewing
// a version restores the preview branch to that version's point in time; once
// a version is older than the project's restore window, Neon refuses, and Dyad
// explains why from Neon's error text alone.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. Each test creates its own Neon
// project and deletes it afterwards.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
import { and, eq } from "drizzle-orm";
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

import { versions } from "@/db/schema";
import {
  settleNeonBackupCleanups,
  versionPreviewHandlerService,
} from "@/ipc/handlers/version_handlers";
import { ipc } from "@/ipc/types";
import {
  getNeonErrorMessage,
  getRetentionWindowFromError,
  isRetentionWindowError,
} from "@/neon_admin/neon_errors";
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
  LIVE_TEST_TIMEOUT_MS,
  type LiveSql,
  branchEndpointId,
  branchSql,
  commit,
  deleteStaleLiveProjects,
  endpointIdOf,
  envOf,
  git,
  listBranches,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
  neonAuthBaseUrl,
  setup,
  sleep,
  snapshotVersion,
  waitForOperations,
} from "@/testing/neon_live_harness";

useNodeNetworking();

/** The restore window the second test shrinks the project to. */
const SHORT_RETENTION_SECONDS = 60;
/** How long Neon may take to start refusing restores past that window. */
const RETENTION_WAIT_MS = 6 * 60 * 1000;

const RESTORE_WINDOW_WARNING =
  /older than your database's restore window \(\d+ (?:second|minute|hour)s?/;

describe.skipIf(!LIVE_NEON_API_KEY)("Neon versions (live Neon API)", () => {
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

  /**
   * A Neon app with two versions: A, with one note, and B, with two. Each
   * version records the database's point in time.
   */
  async function createAppWithTwoVersions(label: string) {
    const { appId, appDir } = await liveApps.create(`neon-${label}`);
    const created = await ipc.neon.createProject({
      name: liveProjectName(label),
      appId,
    });
    projects.track(created.id);
    const projectId = created.id;
    const app = await liveApps.row(appId);
    const developmentBranchId = app.neonDevelopmentBranchId!;
    const previewBranchId = app.neonPreviewBranchId!;
    const dev = await branchSql(projectId, developmentBranchId);
    await dev.query(`create table notes (body text)`);
    await dev.query(`insert into notes values ('A')`);
    const versionA = commit(appDir, "A");
    await snapshotVersion(appId);
    await dev.query(`insert into notes values ('B')`);
    const versionB = commit(appDir, "B");
    await snapshotVersion(appId);
    return {
      appId,
      appDir,
      projectId,
      developmentBranchId,
      previewBranchId,
      dev,
      versionA,
      versionB,
    };
  }

  const notes = async (sql: LiveSql) =>
    (
      (await sql.query(`select body from notes order by body`)) as {
        body: string;
      }[]
    ).map((row) => row.body);

  it(
    "shows each version's data on the preview branch without touching development",
    async () => {
      const {
        appId,
        appDir,
        projectId,
        developmentBranchId,
        previewBranchId,
        dev,
        versionA,
        versionB,
      } = await createAppWithTwoVersions("preview");
      const developmentAuthUrl = await neonAuthBaseUrl(
        projectId,
        developmentBranchId,
      );
      const developmentEndpoint = await branchEndpointId(
        projectId,
        developmentBranchId,
      );
      const previewEndpoint = await branchEndpointId(
        projectId,
        previewBranchId,
      );
      const branchCount = (await listBranches(projectId)).length;

      const atA = await versionPreviewHandlerService.checkoutVersion({
        purpose: "preview",
        appId,
        versionId: versionA,
      });
      expect(atA.notification).toBeNull();
      let env = await envOf(appDir);
      expect(endpointIdOf(env.DATABASE_URL)).toBe(previewEndpoint);
      expect(env.POSTGRES_URL).toBe(env.DATABASE_URL);
      // An earlier version's code must not push its schema to the database.
      expect(env.DYAD_DISABLE_DB_PUSH).toBe("true");
      expect(env.NEON_AUTH_BASE_URL).toBe(developmentAuthUrl);
      const preview = await branchSql(projectId, previewBranchId);
      expect(await notes(preview)).toEqual(["A"]);
      expect(await notes(dev)).toEqual(["A", "B"]);
      expect(git(appDir, "rev-parse", "HEAD")).toBe(versionA);

      const atB = await versionPreviewHandlerService.checkoutVersion({
        purpose: "preview",
        appId,
        versionId: versionB,
      });
      expect(atB.notification).toBeNull();
      expect(await notes(preview)).toEqual(["A", "B"]);

      await versionPreviewHandlerService.checkoutVersion({
        purpose: "return",
        appId,
        branch: "main",
      });
      env = await envOf(appDir);
      expect(endpointIdOf(env.DATABASE_URL)).toBe(developmentEndpoint);
      expect(env.POSTGRES_URL).toBe(env.DATABASE_URL);
      expect(env.DYAD_DISABLE_DB_PUSH).not.toBe("true");
      expect(env.NEON_AUTH_BASE_URL).toBe(developmentAuthUrl);
      expect(await notes(dev)).toEqual(["A", "B"]);
      // Viewing versions restores preview in place and leaves no branches.
      expect(await listBranches(projectId)).toHaveLength(branchCount);
    },
    LIVE_TEST_TIMEOUT_MS,
  );

  it(
    "explains that a version older than the restore window can't be restored, and keeps the current database",
    async () => {
      const {
        appId,
        appDir,
        projectId,
        developmentBranchId,
        previewBranchId,
        dev,
        versionA,
      } = await createAppWithTwoVersions("retention");
      const developmentEndpoint = await branchEndpointId(
        projectId,
        developmentBranchId,
      );
      const versionRow = await harness.db.query.versions.findFirst({
        where: and(
          eq(versions.appId, appId),
          eq(versions.commitHash, versionA),
        ),
      });
      const timestampA = versionRow!.neonDbTimestamp!;
      expect(timestampA).toBeTruthy();

      await waitForOperations(projectId);
      await setup(() =>
        liveNeon.updateProject(projectId, {
          project: { history_retention_seconds: SHORT_RETENTION_SECONDS },
        }),
      );
      await waitForOperations(projectId);

      // Wait until Neon refuses to restore version A's point in time.
      let refusal: unknown;
      const deadline = Date.now() + RETENTION_WAIT_MS;
      while (refusal === undefined && Date.now() < deadline) {
        await sleep(15_000);
        await waitForOperations(projectId);
        try {
          await liveNeon.restoreProjectBranch(projectId, previewBranchId, {
            source_branch_id: developmentBranchId,
            source_timestamp: timestampA,
          });
        } catch (error) {
          if (!isRetentionWindowError(error)) {
            throw new Error(
              `Neon refused the restore for another reason: ${getNeonErrorMessage(error)}`,
            );
          }
          refusal = error;
        }
      }
      expect(
        refusal,
        `Neon still restored a point in time more than ${SHORT_RETENTION_SECONDS} seconds back after ${RETENTION_WAIT_MS / 1000} seconds`,
      ).toBeDefined();
      expect(
        getRetentionWindowFromError(refusal),
        `Dyad couldn't read the window from: ${getNeonErrorMessage(refusal)}`,
      ).toMatch(/^\d+ (?:second|minute|hour)s?\b/);
      const branchCount = (await listBranches(projectId)).length;

      // Viewing the version: the code is shown, on the development database.
      const viewed = await versionPreviewHandlerService.checkoutVersion({
        purpose: "preview",
        appId,
        versionId: versionA,
      });
      expect(viewed.notification?.kind).toBe("warning");
      expect(viewed.notification?.message).toMatch(RESTORE_WINDOW_WARNING);
      const env = await envOf(appDir);
      expect(endpointIdOf(env.DATABASE_URL)).toBe(developmentEndpoint);
      expect(git(appDir, "rev-parse", "HEAD")).toBe(versionA);
      await versionPreviewHandlerService.checkoutVersion({
        purpose: "return",
        appId,
        branch: "main",
      });

      // Restoring the version: the code is restored, the database kept.
      const reverted = await versionPreviewHandlerService.revertVersion({
        appId,
        previousVersionId: versionA,
      });
      await settleNeonBackupCleanups();
      expect(reverted.notification?.kind).toBe("warning");
      expect(reverted.notification?.message).toMatch(RESTORE_WINDOW_WARNING);
      expect(await notes(dev)).toEqual(["A", "B"]);
      expect(await listBranches(projectId)).toHaveLength(branchCount);
    },
    LIVE_TEST_TIMEOUT_MS + RETENTION_WAIT_MS,
  );
});
