import { neon } from "@neondatabase/serverless";
import log from "electron-log";
import { IS_TEST_BUILD } from "./test_utils";
import { retryTestDatabaseCleanup } from "./test_database_cleanup_retry";
import { getNeonClient } from "../../neon_admin/neon_management_client";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";

const logger = log.scope("neon_test_data");

interface TestDatabaseTable {
  /** The table's `pg_class` oid, as text. */
  id: string;
  schema_name: string;
  table_name: string;
  extension_owned: boolean;
  can_truncate: boolean;
  can_delete: boolean;
  can_select: boolean;
  /**
   * Oids of the other tables this table's foreign keys reference. A key on a
   * partition counts as its partitioned table's, and a key referencing a
   * partition as referencing its partitioned table: discovery lists only
   * those, and clearing one clears all of its partitions.
   */
  referenced_ids: string[];
  /**
   * The subset whose keys change this table's rows when the referenced rows
   * are deleted: ON DELETE CASCADE, SET NULL or SET DEFAULT.
   */
  cascading_ids: string[];
}

// These are service metadata, not test-user data. Removing project_config
// makes every auth request fail with "Project config not found"; jwks holds
// the signing keys the service and its clients use to verify tokens.
const NEON_AUTH_SERVICE_TABLES = new Set(["project_config", "jwks"]);
const MIGRATION_SCHEMAS = new Set(["drizzle", "supabase_migrations"]);
const MIGRATION_TABLES = new Set([
  "__drizzle_migrations",
  "_prisma_migrations",
  "schema_migrations",
  "knex_migrations",
  "knex_migrations_lock",
  "SequelizeMeta",
]);

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** Verify the target once per run, before exposing any destructive operation. */
export async function createNeonTestDataCleaner({
  databaseUrl,
  projectId,
  branchId,
  protectedBranchIds,
}: {
  databaseUrl: string;
  projectId: string;
  branchId: string;
  protectedBranchIds: (string | null)[];
}): Promise<(signal?: AbortSignal) => Promise<void>> {
  if (!branchId || protectedBranchIds.includes(branchId)) {
    throw new DyadError(
      "Refusing to clear a non-test Neon branch.",
      DyadErrorKind.Precondition,
    );
  }
  if (IS_TEST_BUILD) return async () => {};
  const client = await getNeonClient();
  const { data } = await client.listProjectBranchEndpoints(projectId, branchId);
  const host = new URL(databaseUrl).hostname.replace(/-pooler(?=\.)/, "");
  if (
    !data.endpoints.some(
      (endpoint) => endpoint.branch_id === branchId && endpoint.host === host,
    )
  ) {
    throw new DyadError(
      "Refusing to clear a database outside the temporary Neon branch.",
      DyadErrorKind.Precondition,
    );
  }
  return (signal) =>
    retryTestDatabaseCleanup(
      () => clearNeonTestData(databaseUrl, signal),
      "Clear temporary Neon test database",
      signal,
    );
}

async function clearNeonTestData(
  databaseUrl: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  // Discover tables on every cleanup: a case may have created another schema
  // or table. Include auth users, sessions, accounts, verification tokens, and
  // organization data while preserving the managed auth service itself.
  const sql = neon(databaseUrl, { fetchOptions: { signal } });
  const tables = (await sql.query(`
    WITH foreign_keys AS (
      SELECT COALESCE(pg_partition_root(con.conrelid)::oid, con.conrelid)
               AS table_id,
             COALESCE(pg_partition_root(con.confrelid)::oid, con.confrelid)
               AS referenced_id,
             con.confdeltype
        FROM pg_constraint con
       WHERE con.contype = 'f'
    )
    SELECT c.oid::text AS id, n.nspname AS schema_name, c.relname AS table_name,
           EXISTS (
             SELECT 1 FROM pg_depend d
              WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                AND d.deptype = 'e'
           ) AS extension_owned,
           has_schema_privilege(n.oid, 'USAGE')
             AND has_table_privilege(c.oid, 'TRUNCATE') AS can_truncate,
           has_schema_privilege(n.oid, 'USAGE')
             AND has_table_privilege(c.oid, 'DELETE') AS can_delete,
           has_schema_privilege(n.oid, 'USAGE')
             AND has_table_privilege(c.oid, 'SELECT') AS can_select,
           ARRAY(
             SELECT DISTINCT fk.referenced_id::text FROM foreign_keys fk
              WHERE fk.table_id = c.oid AND fk.referenced_id <> c.oid
           ) AS referenced_ids,
           ARRAY(
             SELECT DISTINCT fk.referenced_id::text FROM foreign_keys fk
              WHERE fk.table_id = c.oid AND fk.referenced_id <> c.oid
                AND fk.confdeltype IN ('c', 'n', 'd')
           ) AS cascading_ids
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p')
       AND NOT c.relispartition
       AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
       AND n.nspname <> 'information_schema'
     ORDER BY n.nspname, c.relname
  `)) as TestDatabaseTable[];
  const { statements, skipped, verified } = planCleanup(tables);
  if (skipped.length > 0) {
    // Their rows carry over into the next case; say so, so a failure caused
    // by leftover rows can be traced back here.
    logger.warn(
      `Test cleanup leaves rows in ${skipped.map(qualifiedName).join(", ")} between cases: the connected role can't delete from these tables, and either can't truncate them or another table references them.`,
    );
  }
  if (statements.length === 0) return;
  if (statements.length === 1) {
    await sql.query(statements[0]);
    return;
  }
  // One round trip, and SET LOCAL needs a transaction.
  const results = await sql.transaction(
    statements.map((statement) => sql.query(statement)),
  );
  if (verified.length === 0) return;
  const remaining = (results.at(-1) as { table_index: number }[]).map(
    ({ table_index }) => verified[table_index],
  );
  if (remaining.length > 0) {
    throw new DyadError(
      `Can't clear ${remaining.map(qualifiedName).join(", ")} before the next test: rows remain after deleting them. A trigger or rule that runs on DELETE may be keeping them.`,
      DyadErrorKind.Precondition,
    );
  }
}

function isPreserved({
  schema_name,
  table_name,
  extension_owned,
}: TestDatabaseTable): boolean {
  return (
    extension_owned ||
    MIGRATION_SCHEMAS.has(schema_name) ||
    MIGRATION_TABLES.has(table_name) ||
    (schema_name === "neon_auth" && NEON_AUTH_SERVICE_TABLES.has(table_name))
  );
}

function qualifiedName({ schema_name, table_name }: TestDatabaseTable): string {
  return `${quoteIdentifier(schema_name)}.${quoteIdentifier(table_name)}`;
}

/**
 * TRUNCATE what the connected role may truncate and DELETE the rest. On a
 * branch with Neon Auth provisioned, the `neon_auth` role owns the auth
 * tables, and the app role may delete their rows but not truncate them.
 * `skipped` lists the non-preserved tables that keep their rows. When
 * `verified` isn't empty, the last statement returns the `table_index` in it
 * of each of those tables that still has rows.
 */
function planCleanup(tables: TestDatabaseTable[]): {
  statements: string[];
  skipped: TestDatabaseTable[];
  verified: TestDatabaseTable[];
} {
  const byId = new Map(tables.map((table) => [table.id, table]));
  const truncating = new Set(
    tables
      .filter((table) => !isPreserved(table) && table.can_truncate)
      .map((table) => table.id),
  );
  // TRUNCATE ... RESTRICT refuses a table that any table outside the statement
  // references, whatever their rows: one being deleted from, a preserved one,
  // or one the role can't clear. So a table referenced by any of them leaves
  // the statement, and so do the tables it references in turn.
  const pending = tables
    .filter((table) => !truncating.has(table.id))
    .map((table) => table.id);
  while (pending.length > 0) {
    for (const id of byId.get(pending.pop()!)!.referenced_ids) {
      if (truncating.delete(id)) pending.push(id);
    }
  }
  // A table the role can't clear either way is left as it is rather than
  // failing every case over rows the cleaner can't remove; the caller logs it.
  const uncleared = tables.filter(
    (table) => !isPreserved(table) && !truncating.has(table.id),
  );
  const deleting = new Set(
    uncleared.filter((table) => table.can_delete).map((table) => table.id),
  );
  const skipped = uncleared.filter((table) => !table.can_delete);
  // Unlike TRUNCATE ... RESTRICT, DELETE follows a key's ON DELETE action into
  // a table that keeps its rows, silently changing them; refuse instead. Any
  // other key makes Postgres refuse the DELETE while its rows point at one.
  for (const table of tables) {
    if (truncating.has(table.id) || deleting.has(table.id)) continue;
    const referenced = table.cascading_ids.find((id) => deleting.has(id));
    if (referenced !== undefined) {
      throw new DyadError(
        `Can't clear ${qualifiedName(byId.get(referenced)!)} before the next test: deleting its rows would change ${qualifiedName(table)}, which keeps its rows, through a foreign key.`,
        DyadErrorKind.Precondition,
      );
    }
  }

  const statements: string[] = [];
  const verified: TestDatabaseTable[] = [];
  if (truncating.size > 0) {
    // Truncate first: app tables often reference Neon Auth's users, whose
    // rows can't be deleted while those references remain. A single statement
    // handles cross-schema foreign keys atomically and resets owned
    // sequences. RESTRICT ensures a new FK from a preserved table fails
    // cleanup rather than silently cascading into auth configuration.
    statements.push(
      `TRUNCATE TABLE ${[...truncating]
        .map((id) => qualifiedName(byId.get(id)!))
        .join(", ")} RESTART IDENTITY RESTRICT`,
    );
  }
  if (deleting.size > 0) {
    // Delete children before the tables they reference: reverse postorder of
    // a walk along foreign keys. Within a cycle of keys, a DELETE that
    // Postgres refuses fails cleanup, which blocks the next case.
    const postorder: string[] = [];
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const referenced of byId.get(id)!.referenced_ids) {
        if (deleting.has(referenced)) visit(referenced);
      }
      postorder.push(id);
    };
    for (const id of deleting) visit(id);
    // Unlike TRUNCATE, DELETE applies row-level security policies to a role
    // that neither owns the table nor bypasses them, silently leaving rows
    // behind. With row security off, Postgres refuses instead.
    //
    // DELETE also leaves these tables' sequences counting on, which is
    // accepted: restarting one requires owning it, as RESTART IDENTITY does,
    // and the role usually doesn't own a table it can't truncate. Every table
    // deleted from here is one that a single TRUNCATE of all tables fails on.
    statements.push(
      "SET LOCAL row_security = off",
      ...postorder
        .reverse()
        .map((id) => `DELETE FROM ${qualifiedName(byId.get(id)!)}`),
    );
    // A DELETE can succeed and still leave rows: a BEFORE DELETE trigger that
    // returns NULL (a soft delete) or a DO INSTEAD rule keeps them. Check, so
    // that cleanup fails instead of the next case running on them. The DELETE
    // passing with row security off means it doesn't apply to the role here
    // either; reading the table takes its own privilege.
    verified.push(
      ...postorder.map((id) => byId.get(id)!).filter((t) => t.can_select),
    );
    if (verified.length > 0) {
      statements.push(
        `SELECT table_index FROM (VALUES ${verified
          .map(
            (table, index) =>
              `(${index}, EXISTS (SELECT 1 FROM ${qualifiedName(table)}))`,
          )
          .join(", ")}) AS cleared(table_index, has_rows) WHERE has_rows`,
      );
    }
  }
  return { statements, skipped, verified };
}
