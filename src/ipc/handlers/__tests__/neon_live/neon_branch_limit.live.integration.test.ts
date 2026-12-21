// Live checks of how Dyad behaves when a Neon project is at its plan's branch
// limit. Dyad recognizes the limit by the error Neon returns, so a change to
// that error (its status, code or text) would turn the queue and the warnings
// below into unexplained failures.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. The test fills a project to its
// limit, so it needs a key whose plan has a small branch limit (Neon's Free
// plan); with a larger limit it is skipped.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
import { randomUUID } from "node:crypto";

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
import {
  settleNeonBackupCleanups,
  versionPreviewHandlerService,
} from "@/ipc/handlers/version_handlers";
import {
  acquireNeonTestBranch,
  isNeonBranchCapacityError,
} from "@/ipc/services/neon_test_branch_lease";
import { ipc } from "@/ipc/types";
import { isBranchLimitError } from "@/neon_admin/neon_errors";
import type { NeonBranchLimitStatus } from "@/shared/neon_branch_limit";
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
  branchSql,
  commit,
  deleteStaleLiveProjects,
  listBranches,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
  neonStatus,
  setup,
  snapshotVersion,
  waitForOperations,
} from "@/testing/neon_live_harness";

useNodeNetworking();

/** Filling a project past this many branches takes too long for a test. */
const MAX_FILLABLE_BRANCH_LIMIT = 25;

describe.skipIf(!LIVE_NEON_API_KEY)("Neon branch limit (live Neon API)", () => {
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
    "warns instead of restoring the database at the limit, and queues test runs for a free branch",
    async (ctx) => {
      const { appId, appDir } = await liveApps.create("neon-branch-limit");
      const created = await ipc.neon.createProject({
        name: liveProjectName("branch-limit"),
        appId,
      });
      const projectId = created.id;
      projects.track(projectId);
      const { data: projectData } = await liveNeon.getProject(projectId);
      const limit = projectData.project.owner?.branches_limit;
      if (!limit || limit > MAX_FILLABLE_BRANCH_LIMIT) {
        ctx.skip(
          `the key's plan allows ${limit ?? "an unknown number of"} branches; use a Free-plan key`,
        );
      }

      const app = await liveApps.row(appId);
      const developmentBranchId = app.neonDevelopmentBranchId!;
      const dev = await branchSql(projectId, developmentBranchId);
      await dev.query(`create table notes (body text)`);
      await dev.query(`insert into notes values ('A')`);
      const versionA = commit(appDir, "A");
      await snapshotVersion(appId);
      commit(appDir, "B");
      await dev.query(`insert into notes values ('B')`);

      // Fill the project with branches (no computes) until Neon refuses one.
      const mainBranchId = (await listBranches(projectId)).find(
        (b) => b.default,
      )!.id;
      const fillers: string[] = [];
      let limitError: unknown;
      for (let i = 0; i <= limit! && limitError === undefined; i++) {
        await waitForOperations(projectId);
        try {
          const { data } = await setup(() =>
            liveNeon.createProjectBranch(projectId, {
              branch: { name: `filler-${i}`, parent_id: mainBranchId },
            }),
          );
          fillers.push(data.branch.id);
        } catch (error) {
          limitError = error;
        }
      }
      expect(limitError, "Neon never refused a branch").toBeDefined();
      expect([400, 403, 409, 422]).toContain(neonStatus(limitError));
      // Dyad tells the limit apart from other failures by this error alone.
      expect(isBranchLimitError(limitError)).toBe(true);
      expect(isNeonBranchCapacityError(limitError)).toBe(true);
      expect(fillers.length).toBeGreaterThan(0);
      const branchesAtLimit = (await listBranches(projectId)).length;

      // A revert keeps the current database as a backup branch, which there is
      // no room for: the code is restored and the user is told why the database
      // isn't.
      const result = await versionPreviewHandlerService.revertVersion({
        appId,
        previousVersionId: versionA,
      });
      await settleNeonBackupCleanups();
      expect(result.notification?.kind).toBe("warning");
      expect(result.notification?.message).toMatch(
        /reached its plan's branch limit/,
      );
      expect(await dev.query(`select body from notes order by body`)).toEqual([
        { body: "A" },
        { body: "B" },
      ]);
      expect(await listBranches(projectId)).toHaveLength(branchesAtLimit);

      // A test run with no other run to wait for is blocked with a way out.
      const blockedStatuses: (NeonBranchLimitStatus | undefined)[] = [];
      await expect(
        acquireNeonTestBranch(await liveApps.row(appId), appDir, randomUUID(), {
          onCapacity: (status) => blockedStatuses.push(status),
        }),
      ).rejects.toThrow(/no active test run can free a branch/);
      expect(blockedStatuses).toContain("blocked");

      // With one branch free, the first run takes it and the second waits for
      // it rather than failing.
      await waitForOperations(projectId);
      await setup(() =>
        liveNeon.deleteProjectBranch(projectId, fillers.pop()!),
      );
      await waitForOperations(projectId);
      const first = await acquireNeonTestBranch(
        await liveApps.row(appId),
        appDir,
        randomUUID(),
        {},
      );
      const secondStatuses: (NeonBranchLimitStatus | undefined)[] = [];
      const second = acquireNeonTestBranch(
        await liveApps.row(appId),
        appDir,
        randomUUID(),
        { onCapacity: (status) => secondStatuses.push(status) },
      );
      // Keep a rejection from going unhandled while the test waits.
      second.catch(() => {});
      await vi.waitFor(() => expect(secondStatuses).toContain("waiting"), {
        timeout: 120_000,
        interval: 500,
      });

      // Releasing the first run's branch lets the second run in. If Neon frees
      // the slot only some time after the delete, the second run is blocked
      // here instead.
      expect(await first.release()).toBe(true);
      const secondLease = await second;
      expect(secondStatuses.at(-1)).toBeUndefined();
      expect((await listBranches(projectId)).map((b) => b.id)).toContain(
        secondLease.branch.branchId,
      );
      expect(await secondLease.release()).toBe(true);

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
    },
    LIVE_TEST_TIMEOUT_MS,
  );
});
