import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
  neon: vi.fn(),
  testBuild: false,
  listProjectBranchEndpoints: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@neondatabase/serverless", () => ({ neon: mocks.neon }));
vi.mock("../../neon_admin/neon_management_client", () => ({
  getNeonClient: async () => ({
    listProjectBranchEndpoints: mocks.listProjectBranchEndpoints,
  }),
}));
vi.mock("./test_utils", () => ({
  get IS_TEST_BUILD() {
    return mocks.testBuild;
  },
}));

vi.mock("electron-log", () => ({
  default: { scope: () => ({ warn: mocks.warn }) },
}));

import { createNeonTestDataCleaner } from "./neon_test_data";
import { DyadErrorKind } from "@/errors/dyad_error";

const target = {
  databaseUrl: "postgres://temporary",
  projectId: "project",
  branchId: "test-branch",
  protectedBranchIds: ["real-branch"],
};
async function clearNeonTestData(databaseUrl: string) {
  const clear = await createNeonTestDataCleaner({ ...target, databaseUrl });
  await clear();
}

interface DiscoveredTable {
  id: string;
  schema_name: string;
  table_name: string;
  extension_owned: boolean;
  can_truncate: boolean;
  can_delete: boolean;
  can_select: boolean;
  referenced_ids: string[];
  cascading_ids: string[];
}

/** A discovery row. Ids are qualified names, so keys read as table names. */
function discovered(
  schema_name: string,
  table_name: string,
  overrides: Partial<DiscoveredTable> = {},
): DiscoveredTable {
  return {
    id: `${schema_name}.${table_name}`,
    schema_name,
    table_name,
    extension_owned: false,
    can_truncate: true,
    can_delete: true,
    can_select: true,
    referenced_ids: [],
    cascading_ids: [],
    ...overrides,
  };
}

/**
 * A table on a branch with Neon Auth provisioned: the `neon_auth` role owns
 * it, so the app role may delete its rows but not truncate it. Better Auth's
 * keys cascade on delete.
 */
function neonAuthTable(table_name: string, references: string[] = []) {
  const ids = references.map((name) => `neon_auth.${name}`);
  return discovered("neon_auth", table_name, {
    can_truncate: false,
    referenced_ids: ids,
    cascading_ids: ids,
  });
}

/** The statements sent after discovery, checked to run as one transaction. */
function transactionStatements(): string[] {
  expect(mocks.transaction).toHaveBeenCalledTimes(1);
  const statements = mocks.query.mock.calls
    .slice(1)
    .map(([statement]) => statement as string);
  // Each query stands for its own statement (see beforeEach), so this checks
  // that the transaction runs exactly these statements, in this order.
  expect(mocks.transaction.mock.calls[0][0]).toEqual(statements);
  return statements;
}

/** The statement that ends cleanup by looking for rows left in `tables`. */
function remainingRowsCheck(...tables: string[]): string {
  const values = tables
    .map((table, index) => `(${index}, EXISTS (SELECT 1 FROM ${table}))`)
    .join(", ");
  return `SELECT table_index FROM (VALUES ${values}) AS cleared(table_index, has_rows) WHERE has_rows`;
}

beforeEach(() => {
  // A query that a test doesn't answer stands for its statement, the way the
  // driver's deferred queries reach `transaction`.
  mocks.query.mockReset().mockImplementation((statement: string) => statement);
  // Every statement returns no rows: no table has rows left.
  mocks.transaction
    .mockReset()
    .mockImplementation(async (queries: unknown[]) => queries.map(() => []));
  mocks.neon
    .mockReset()
    .mockReturnValue({ query: mocks.query, transaction: mocks.transaction });
  mocks.testBuild = false;
  mocks.warn.mockReset();
  mocks.listProjectBranchEndpoints.mockReset().mockResolvedValue({
    data: { endpoints: [{ host: "temporary", branch_id: "test-branch" }] },
  });
});

describe("clearNeonTestData", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["discovery", "truncate"])(
    "retries a wrapped connection error during %s",
    async (phase) => {
      vi.useFakeTimers();
      const error = Object.assign(
        new Error("Error connecting to database: fetch failed"),
        {
          sourceError: new TypeError("fetch failed", {
            cause: Object.assign(new Error("socket hang up"), {
              code: "ECONNRESET",
            }),
          }),
        },
      );
      const tables = [discovered("public", "todos")];
      if (phase === "truncate") mocks.query.mockResolvedValueOnce(tables);
      mocks.query
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(tables)
        .mockResolvedValueOnce([]);
      const clearing = clearNeonTestData(target.databaseUrl);
      await vi.runAllTimersAsync();
      await expect(clearing).resolves.toBeUndefined();
      expect(mocks.query).toHaveBeenCalledTimes(phase === "truncate" ? 4 : 3);
      expect(mocks.query).toHaveBeenLastCalledWith(
        'TRUNCATE TABLE "public"."todos" RESTART IDENTITY RESTRICT',
      );
      expect(mocks.listProjectBranchEndpoints).toHaveBeenCalledTimes(1);
    },
  );

  it("propagates exhausted network retries so the next case stays blocked", async () => {
    vi.useFakeTimers();
    const error = Object.assign(new Error("Error connecting to database"), {
      sourceError: new TypeError("fetch failed"),
    });
    mocks.query.mockRejectedValue(error);
    const rejected = expect(clearNeonTestData(target.databaseUrl)).rejects.toBe(
      error,
    );
    await vi.runAllTimersAsync();
    await rejected;
    expect(mocks.query).toHaveBeenCalledTimes(4);
  });

  it("preserves cancellation from the Neon driver without retrying", async () => {
    const controller = new AbortController();
    const reason = new Error("Test case lifecycle is closing.");
    const clear = await createNeonTestDataCleaner(target);
    mocks.query.mockImplementation(async () => {
      controller.abort(reason);
      throw Object.assign(new Error("Error connecting to database"), {
        sourceError: reason,
      });
    });
    await expect(clear(controller.signal)).rejects.toBe(reason);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("preserves Neon Auth configuration and signing keys while clearing auth and application data", async () => {
    // The managed schema from the affected app: project_config and jwks live
    // alongside ordinary Better Auth records, so truncating the whole schema
    // made the next signup fail with 'Project config not found'. Its app role
    // owned these tables, so it may truncate them.
    const authTables = [
      "account",
      "invitation",
      "member",
      "organization",
      "session",
      "user",
      "verification",
    ];
    mocks.query
      .mockResolvedValueOnce([
        ...authTables.map((table_name) => discovered("neon_auth", table_name)),
        discovered("neon_auth", "project_config"),
        discovered("neon_auth", "jwks"),
        discovered("public", "todos"),
        discovered("auth", "users"),
        discovered("custom", "project_config"),
        discovered("custom", "jwks"),
      ])
      .mockResolvedValueOnce([]);

    await clearNeonTestData("postgres://temporary");

    expect(mocks.neon).toHaveBeenCalledWith(
      "postgres://temporary",
      expect.anything(),
    );
    const cleanup = mocks.query.mock.calls[1][0];
    expect(cleanup).not.toContain('"neon_auth"."project_config"');
    expect(cleanup).not.toContain('"neon_auth"."jwks"');
    for (const table of authTables)
      expect(cleanup).toContain(`"neon_auth"."${table}"`);
    for (const table of [
      '"public"."todos"',
      '"auth"."users"',
      '"custom"."project_config"',
      '"custom"."jwks"',
    ])
      expect(cleanup).toContain(table);
    // CASCADE could still erase excluded configuration through a foreign key.
    expect(cleanup).toMatch(/^TRUNCATE TABLE .+ RESTART IDENTITY RESTRICT$/);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does nothing when only managed configuration tables exist", async () => {
    mocks.query.mockResolvedValueOnce([
      discovered("neon_auth", "project_config"),
      discovered("neon_auth", "jwks"),
    ]);
    await clearNeonTestData("postgres://temporary");
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("preserves extension data and migration bookkeeping", async () => {
    mocks.query
      .mockResolvedValueOnce([
        discovered("public", "spatial_ref_sys", { extension_owned: true }),
        discovered("drizzle", "custom_history"),
        discovered("supabase_migrations", "schema_migrations"),
        discovered("public", "__drizzle_migrations"),
        discovered("public", "_prisma_migrations"),
        discovered("public", "todos"),
      ])
      .mockResolvedValueOnce([]);
    await clearNeonTestData(target.databaseUrl);
    expect(mocks.query.mock.calls[1][0]).toBe(
      'TRUNCATE TABLE "public"."todos" RESTART IDENTITY RESTRICT',
    );
    expect(mocks.query.mock.calls[0][0]).toContain("d.deptype = 'e'");
    // Keeping preserved tables is intended, so it isn't reported.
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("deletes rows from Neon Auth tables the app role can't truncate, after truncating app tables", async () => {
    // From a user's run: with Neon Auth provisioned, truncating
    // neon_auth.account failed with 'permission denied for table account'
    // and blocked every test case.
    mocks.query.mockResolvedValueOnce([
      neonAuthTable("account", ["user"]),
      neonAuthTable("invitation", ["organization", "user"]),
      discovered("neon_auth", "jwks", { can_truncate: false }),
      neonAuthTable("member", ["organization", "user"]),
      neonAuthTable("organization"),
      discovered("neon_auth", "project_config", { can_truncate: false }),
      neonAuthTable("session", ["user"]),
      neonAuthTable("user"),
      neonAuthTable("verification"),
      // The app's own table may reference Neon Auth's users.
      discovered("public", "tasks", {
        referenced_ids: ["neon_auth.user"],
        cascading_ids: ["neon_auth.user"],
      }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    const discovery = mocks.query.mock.calls[0][0] as string;
    expect(discovery).toContain("has_table_privilege(c.oid, 'TRUNCATE')");
    expect(discovery).toContain("has_table_privilege(c.oid, 'DELETE')");
    const statements = transactionStatements();
    // Truncated first: its rows reference users that are deleted afterwards.
    expect(statements.slice(0, 2)).toEqual([
      'TRUNCATE TABLE "public"."tasks" RESTART IDENTITY RESTRICT',
      "SET LOCAL row_security = off",
    ]);
    const deletes = statements.slice(2, -1);
    // Then each table deleted from is checked for rows left behind.
    expect(statements.at(-1)).toBe(
      remainingRowsCheck(
        ...deletes.map((statement) => statement.replace("DELETE FROM ", "")),
      ),
    );
    expect([...deletes].sort()).toEqual(
      [
        "account",
        "invitation",
        "member",
        "organization",
        "session",
        "user",
        "verification",
      ].map((name) => `DELETE FROM "neon_auth"."${name}"`),
    );
    const position = (name: string) =>
      deletes.indexOf(`DELETE FROM "neon_auth"."${name}"`);
    for (const [child, parent] of [
      ["account", "user"],
      ["invitation", "organization"],
      ["invitation", "user"],
      ["member", "organization"],
      ["member", "user"],
      ["session", "user"],
    ]) {
      expect(position(child)).toBeLessThan(position(parent));
    }
  });

  it("deletes rows from tables that a table the role can't truncate references", async () => {
    // TRUNCATE ... RESTRICT would refuse todos, and then users, while a table
    // outside the statement references them.
    mocks.query.mockResolvedValueOnce([
      discovered("public", "notes"),
      discovered("public", "todos", { referenced_ids: ["public.users"] }),
      discovered("public", "users"),
      discovered("vendor", "audit", {
        can_truncate: false,
        referenced_ids: ["public.todos"],
      }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(transactionStatements()).toEqual([
      'TRUNCATE TABLE "public"."notes" RESTART IDENTITY RESTRICT',
      "SET LOCAL row_security = off",
      'DELETE FROM "vendor"."audit"',
      'DELETE FROM "public"."todos"',
      'DELETE FROM "public"."users"',
      remainingRowsCheck(
        '"vendor"."audit"',
        '"public"."todos"',
        '"public"."users"',
      ),
    ]);
  });

  it.each([
    {
      kind: "a table the role can neither truncate nor delete from",
      overrides: { can_truncate: false, can_delete: false },
      warns: true,
    },
    {
      kind: "a preserved table",
      overrides: { extension_owned: true },
      warns: false,
    },
  ])(
    "deletes rows from tables that $kind references",
    async ({ overrides, warns }) => {
      // TRUNCATE ... RESTRICT refuses todos, and then users, while a table
      // outside the statement references them, even one that keeps its rows.
      mocks.query.mockResolvedValueOnce([
        discovered("public", "notes"),
        discovered("public", "todos", { referenced_ids: ["public.users"] }),
        discovered("public", "users"),
        discovered("vendor", "audit", {
          ...overrides,
          referenced_ids: ["public.todos"],
        }),
      ]);

      await clearNeonTestData(target.databaseUrl);

      expect(transactionStatements()).toEqual([
        'TRUNCATE TABLE "public"."notes" RESTART IDENTITY RESTRICT',
        "SET LOCAL row_security = off",
        'DELETE FROM "public"."todos"',
        'DELETE FROM "public"."users"',
        remainingRowsCheck('"public"."todos"', '"public"."users"'),
      ]);
      if (warns) {
        expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('leaves rows in "vendor"."audit" between'),
        );
      } else {
        expect(mocks.warn).not.toHaveBeenCalled();
      }
    },
  );

  it("leaves a table the role may only truncate when a table outside the statement references it", async () => {
    // TRUNCATE ... RESTRICT refuses users while audit references it, and the
    // role can't delete from users. Kept as it is, users in turn keeps orgs
    // out of the statement.
    mocks.query.mockResolvedValueOnce([
      discovered("public", "notes"),
      discovered("public", "orgs"),
      discovered("public", "users", {
        can_delete: false,
        referenced_ids: ["public.orgs"],
      }),
      discovered("vendor", "audit", {
        can_truncate: false,
        referenced_ids: ["public.users"],
      }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(transactionStatements()).toEqual([
      'TRUNCATE TABLE "public"."notes" RESTART IDENTITY RESTRICT',
      "SET LOCAL row_security = off",
      'DELETE FROM "vendor"."audit"',
      'DELETE FROM "public"."orgs"',
      remainingRowsCheck('"vendor"."audit"', '"public"."orgs"'),
    ]);
    // Its rows carry over into the next case, so the log names it.
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('leaves rows in "public"."users" between'),
    );
  });

  it("leaves tables the role can neither truncate nor delete from, and logs them", async () => {
    mocks.query.mockResolvedValueOnce([
      discovered("neon_auth", "service_state", {
        can_truncate: false,
        can_delete: false,
      }),
      discovered("public", "todos"),
      discovered("vendor", "locks", { can_truncate: false, can_delete: false }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.query).toHaveBeenLastCalledWith(
      'TRUNCATE TABLE "public"."todos" RESTART IDENTITY RESTRICT',
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    // One warning names every table left uncleared.
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        'leaves rows in "neon_auth"."service_state", "vendor"."locks" between',
      ),
    );
  });

  it("logs tables it leaves even when there is nothing else to clear", async () => {
    mocks.query.mockResolvedValueOnce([
      discovered("vendor", "locks", { can_truncate: false, can_delete: false }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('leaves rows in "vendor"."locks" between'),
    );
  });

  it.each([
    { kind: "the role can't truncate", user: neonAuthTable("user") },
    // Truncating it instead would fail too: jwks references it.
    { kind: "the role may truncate", user: discovered("neon_auth", "user") },
  ])(
    "refuses to delete rows from a table $kind when its foreign keys would change a table that keeps its rows",
    async ({ user }) => {
      mocks.query.mockResolvedValueOnce([
        discovered("neon_auth", "jwks", {
          can_truncate: false,
          referenced_ids: ["neon_auth.user"],
          cascading_ids: ["neon_auth.user"],
        }),
        user,
      ]);

      await expect(clearNeonTestData(target.databaseUrl)).rejects.toThrow(
        `Can't clear "neon_auth"."user" before the next test: deleting its rows would change "neon_auth"."jwks"`,
      );
      expect(mocks.query).toHaveBeenCalledTimes(1);
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it("leaves a non-cascading foreign key from a table that keeps its rows to Postgres", async () => {
    // Postgres refuses the DELETE itself if a kept row still points at a
    // deleted one, so only keys that would change kept rows are refused.
    mocks.query.mockResolvedValueOnce([
      discovered("neon_auth", "jwks", {
        can_truncate: false,
        referenced_ids: ["neon_auth.user"],
      }),
      neonAuthTable("user"),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(transactionStatements()).toEqual([
      "SET LOCAL row_security = off",
      'DELETE FROM "neon_auth"."user"',
      remainingRowsCheck('"neon_auth"."user"'),
    ]);
  });

  it("attributes foreign keys on or to a partition to its partitioned table", async () => {
    // Discovery lists only partitioned tables, not their partitions, yet a
    // partition can carry a key of its own. One cascading from Neon Auth's
    // users into a migration table's partition must still be refused.
    mocks.query.mockResolvedValueOnce([
      discovered("drizzle", "events", {
        referenced_ids: ["neon_auth.user"],
        cascading_ids: ["neon_auth.user"],
      }),
      neonAuthTable("user"),
    ]);

    await expect(clearNeonTestData(target.databaseUrl)).rejects.toThrow(
      `Can't clear "neon_auth"."user" before the next test: deleting its rows would change "drizzle"."events"`,
    );
    const discovery = mocks.query.mock.calls[0][0] as string;
    expect(discovery).toContain("pg_partition_root(con.conrelid)");
    expect(discovery).toContain("pg_partition_root(con.confrelid)");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails when rows remain after deleting, as a soft-delete trigger leaves them", async () => {
    mocks.query.mockResolvedValueOnce([
      neonAuthTable("session", ["user"]),
      neonAuthTable("user"),
    ]);
    // A BEFORE DELETE trigger returning NULL kept the users.
    mocks.transaction.mockImplementationOnce(async (queries: unknown[]) => [
      ...queries.slice(0, -1).map(() => []),
      [{ table_index: 1 }],
    ]);

    const clearing = clearNeonTestData(target.databaseUrl);

    await expect(clearing).rejects.toThrow(
      `Can't clear "neon_auth"."user" before the next test: rows remain after deleting them.`,
    );
    await expect(clearing).rejects.toMatchObject({
      kind: DyadErrorKind.Precondition,
    });
    expect(transactionStatements().at(-1)).toBe(
      remainingRowsCheck('"neon_auth"."session"', '"neon_auth"."user"'),
    );
  });

  it("checks only the tables the role can read for rows left after deleting", async () => {
    mocks.query.mockResolvedValueOnce([
      discovered("neon_auth", "session", {
        can_truncate: false,
        can_select: false,
        referenced_ids: ["neon_auth.user"],
        cascading_ids: ["neon_auth.user"],
      }),
      neonAuthTable("user"),
      discovered("vendor", "log", { can_truncate: false, can_select: false }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(transactionStatements()).toEqual([
      "SET LOCAL row_security = off",
      'DELETE FROM "vendor"."log"',
      'DELETE FROM "neon_auth"."session"',
      'DELETE FROM "neon_auth"."user"',
      remainingRowsCheck('"neon_auth"."user"'),
    ]);
  });

  it("skips the check when the role can read none of the tables it deleted from", async () => {
    mocks.query.mockResolvedValueOnce([
      discovered("vendor", "log", { can_truncate: false, can_select: false }),
    ]);

    await clearNeonTestData(target.databaseUrl);

    expect(transactionStatements()).toEqual([
      "SET LOCAL row_security = off",
      'DELETE FROM "vendor"."log"',
    ]);
  });

  it("does not retry a database refusal of the cleanup transaction", async () => {
    const refusal = Object.assign(
      new Error("permission denied for table account"),
      { code: "42501" },
    );
    mocks.query.mockResolvedValueOnce([
      neonAuthTable("account", ["user"]),
      neonAuthTable("user"),
    ]);
    mocks.transaction.mockRejectedValueOnce(refusal);

    await expect(clearNeonTestData(target.databaseUrl)).rejects.toBe(refusal);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    { branchId: "real-branch" },
    { databaseUrl: "postgres://production" },
    { branchId: "different-branch" },
  ])(
    "refuses unsafe database targets before any SQL (%j)",
    async (override) => {
      await expect(
        createNeonTestDataCleaner({ ...target, ...override }),
      ).rejects.toThrow("Refusing to clear");
      expect(mocks.neon).not.toHaveBeenCalled();
    },
  );

  it("validates once per run and forwards cancellation to SQL requests", async () => {
    const clear = await createNeonTestDataCleaner(target);
    mocks.query.mockResolvedValue([]);
    const signal = new AbortController().signal;
    await clear(signal);
    await clear(signal);
    expect(mocks.listProjectBranchEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.neon).toHaveBeenCalledWith(target.databaseUrl, {
      fetchOptions: { signal },
    });
  });

  it("accepts the pooler hostname of the verified temporary endpoint", async () => {
    mocks.listProjectBranchEndpoints.mockResolvedValue({
      data: {
        endpoints: [
          { host: "ep-test.region.neon.tech", branch_id: target.branchId },
        ],
      },
    });
    mocks.query.mockResolvedValue([]);
    const clear = await createNeonTestDataCleaner({
      ...target,
      databaseUrl:
        "postgres://user:password@ep-test-pooler.region.neon.tech/database",
    });
    await clear();
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("quotes discovered identifiers and discovers new tables on the next cleanup", async () => {
    mocks.query
      .mockResolvedValueOnce([discovered('custom"schema', 'table"; --')])
      .mockResolvedValueOnce([]);
    await clearNeonTestData("postgres://temporary");
    expect(mocks.query.mock.calls[1][0]).toBe(
      'TRUNCATE TABLE "custom""schema"."table""; --" RESTART IDENTITY RESTRICT',
    );
    mocks.query
      .mockResolvedValueOnce([discovered("later", "new_table")])
      .mockResolvedValueOnce([]);
    await clearNeonTestData("postgres://temporary");
    expect(mocks.query.mock.calls[3][0]).toBe(
      'TRUNCATE TABLE "later"."new_table" RESTART IDENTITY RESTRICT',
    );
  });

  it("propagates a cleanup failure so another case cannot run with dirty data", async () => {
    mocks.query
      .mockResolvedValueOnce([discovered("neon_auth", "user")])
      .mockRejectedValueOnce(new Error("preserved table references user"));
    await expect(clearNeonTestData("postgres://temporary")).rejects.toThrow(
      "preserved table references user",
    );
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  it("skips database access for Dyad's fake-provider E2E build", async () => {
    mocks.testBuild = true;
    await clearNeonTestData("postgres://fake");
    expect(mocks.neon).not.toHaveBeenCalled();
  });
});
