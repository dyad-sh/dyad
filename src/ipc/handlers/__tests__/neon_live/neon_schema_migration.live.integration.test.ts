// Live checks of moving schema changes from the development branch to
// production (the migration panel). Dyad's E2E build stubs the schema diff,
// the SQL and Neon's branch metadata, so only these check the real thing:
// the diff against Neon's Postgres version and roles, the all-or-nothing apply,
// and the check that production didn't change after the preview.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. Each test creates its own Neon
// project and deletes it afterwards.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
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

import { isDyadError } from "@/errors/dyad_error";
import { ipc } from "@/ipc/types";
import { getProductionBranchId } from "@/ipc/utils/neon_utils";
import {
  executeNeonStatementsInTransaction,
  getNeonProjectInfo,
  getNeonTableSchema,
} from "@/neon_admin/neon_context";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import {
  LIVE_NEON_API_KEY,
  useNodeNetworking,
} from "@/testing/neon_live_client";
import {
  LIVE_CLEANUP_TIMEOUT_MS,
  LIVE_TEST_TIMEOUT_MS,
  branchSql,
  deleteStaleLiveProjects,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
  sleep,
} from "@/testing/neon_live_harness";

useNodeNetworking();

/** How long a user might read the preview before applying it. */
const REVIEW_PAUSE_MS = 30_000;
/** How long Neon may take to report a write on the production branch. */
const PRODUCTION_UPDATE_WAIT_MS = 60_000;

describe.skipIf(!LIVE_NEON_API_KEY)(
  "Neon schema migration (live Neon API)",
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

    /** An app on a new Neon project, with SQL on its production and development branches. */
    async function createNeonApp(label: string) {
      const { appId } = await liveApps.create(`neon-${label}`);
      const created = await ipc.neon.createProject({
        name: liveProjectName(label),
        appId,
      });
      projects.track(created.id);
      const projectId = created.id;
      const developmentBranchId = (await liveApps.row(appId))
        .neonDevelopmentBranchId!;
      const { branchId: productionBranchId } =
        await getProductionBranchId(projectId);
      return {
        appId,
        projectId,
        developmentBranchId,
        productionBranchId,
        dev: await branchSql(projectId, developmentBranchId),
        prod: await branchSql(projectId, productionBranchId),
      };
    }

    it(
      "previews development's schema changes and applies them to production, keeping production's data",
      async () => {
        const {
          appId,
          projectId,
          developmentBranchId,
          productionBranchId,
          dev,
          prod,
        } = await createNeonApp("migrate");
        const notesTable = `create table notes (id serial primary key, body text not null)`;
        await prod.query(notesTable);
        await prod.query(`insert into notes(body) values ('production row')`);
        await dev.query(notesTable);
        // The kinds of change an app's schema push makes on development.
        await dev.query(`create type mood as enum ('happy', 'sad')`);
        await dev.query(`alter table notes add column mood mood`);
        await dev.query(`create index notes_body_idx on notes (body)`);
        await dev.query(
          `create table tags (id int generated always as identity primary key, name text not null unique)`,
        );
        await dev.query(
          `create table note_tags (note_id int not null references notes(id) on delete cascade, tag_id int not null references tags(id), primary key (note_id, tag_id))`,
        );

        const preview = await ipc.migration.preview({ appId });
        const sql = preview.statements.join("\n");
        // Only additions: anything else (such as a grant or role that differs
        // between Neon's branches) would be applied to production too.
        expect(preview.hasDataLoss, sql).toBe(false);
        expect(preview.warningReasons).toEqual([]);
        expect(sql).not.toMatch(/neon_auth|neon_service|authenticator/i);
        for (const object of ["mood", "notes_body_idx", "tags", "note_tags"]) {
          expect(sql, object).toContain(object);
        }

        // Nothing changes production while the user reads the preview.
        await sleep(REVIEW_PAUSE_MS);
        expect(
          await ipc.migration.migrate({
            appId,
            migrationId: preview.migrationId,
          }),
        ).toEqual({ success: true });

        expect(
          await getNeonTableSchema({ projectId, branchId: productionBranchId }),
        ).toBe(
          await getNeonTableSchema({
            projectId,
            branchId: developmentBranchId,
          }),
        );
        expect(await prod.query(`select body, mood from notes`)).toEqual([
          { body: "production row", mood: null },
        ]);
        await prod.query(`insert into tags(name) values ('works')`);

        const again = await ipc.migration.preview({ appId });
        expect(again.statements).toEqual([]);
        expect(
          await ipc.migration.migrate({
            appId,
            migrationId: again.migrationId,
          }),
        ).toEqual({ success: true, noChanges: true });

        // The project summary the agent reads.
        const info = await getNeonProjectInfo({
          projectId,
          branchId: developmentBranchId,
        });
        for (const text of [
          '"notes"',
          '"tags"',
          '"note_tags"',
          '"development"',
        ]) {
          expect(info, text).toContain(text);
        }
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "applies a batch of statements all or nothing",
      async () => {
        const { projectId, mainBranch } = await projects.create("transaction");
        const sql = await branchSql(projectId, mainBranch.id);
        const exists = async (table: string) =>
          (
            (await sql.query(`select to_regclass($1) is not null as present`, [
              `public.${table}`,
            ])) as { present: boolean }[]
          )[0].present;

        const failed = await executeNeonStatementsInTransaction({
          projectId,
          branchId: mainBranch.id,
          statements: [
            `create table tx_first (id int primary key)`,
            `insert into tx_missing values (1)`,
          ],
        }).catch((error: unknown) => error);
        expect(isDyadError(failed)).toBe(true);
        expect((failed as Error).message).toMatch(/transaction rolled back/);
        expect(await exists("tx_first")).toBe(false);

        expect(
          await executeNeonStatementsInTransaction({
            projectId,
            branchId: mainBranch.id,
            statements: [
              `create table tx_parent (id int primary key)`,
              `create table tx_child (parent_id int references tx_parent(id))`,
            ],
          }),
        ).toEqual({ executed: 2 });
        expect(await exists("tx_parent")).toBe(true);
        expect(await exists("tx_child")).toBe(true);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "refuses to apply a preview once production has changed",
      async () => {
        const { appId, projectId, prod, dev } = await createNeonApp("drift");
        await dev.query(
          `create table drafts (id serial primary key, body text)`,
        );
        const preview = await ipc.migration.preview({ appId });
        expect(preview.statements.join("\n")).toContain("drafts");
        const { updatedAt: previewedAt } =
          await getProductionBranchId(projectId);

        // Someone changes production after the preview.
        await prod.query(`create table hotfix (id int)`);
        let updatedAt = previewedAt;
        const deadline = Date.now() + PRODUCTION_UPDATE_WAIT_MS;
        while (updatedAt === previewedAt && Date.now() < deadline) {
          await sleep(5000);
          ({ updatedAt } = await getProductionBranchId(projectId));
        }
        expect(
          updatedAt,
          "Neon didn't advance the production branch's updated_at after a schema change, so Dyad can't tell production changed since the preview",
        ).not.toBe(previewedAt);

        await expect(
          ipc.migration.migrate({ appId, migrationId: preview.migrationId }),
        ).rejects.toThrow(
          /production database changed since this migration was previewed/,
        );
        expect(
          await prod.query(`select to_regclass('public.drafts') as drafts`),
        ).toEqual([{ drafts: null }]);
      },
      LIVE_TEST_TIMEOUT_MS,
    );
  },
);
