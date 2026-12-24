// neon-sim state: project/branch registry (in-memory) + Postgres admin ops.
import crypto from "node:crypto";
import pg from "pg";

const PG_HOST = process.env.SIM_PG_HOST ?? "127.0.0.1";
const PG_PORT = Number(process.env.SIM_PG_PORT ?? 5432);
const PG_ADMIN_USER = process.env.SIM_PG_ADMIN_USER ?? "mini";

// The app role, standing in for Neon's neondb_owner.
export const SIM_ROLE = "simuser";
export const SIM_ROLE_PASSWORD = "simpass";
// Owns each branch's neon_auth schema, as the neon_auth role does on real Neon.
// It is not named neon_auth because roles are cluster-wide here: a role by that
// name would exist in every branch database, including ones where real Neon
// has none, and Dyad drops or warns about a neon_auth role it finds.
export const SIM_AUTH_ROLE = "simauth";
export const SIM_AUTH_ROLE_PASSWORD = "simauthpass";
// What the app role may do to Neon Auth's tables on real Neon (probed live,
// December 2026): no TRUNCATE or TRIGGER, and no ALTER, index or policy,
// which need ownership.
export const NEON_AUTH_APP_PRIVILEGES =
  "SELECT, INSERT, UPDATE, DELETE, REFERENCES";
// URI host per the S-SQL spike verdict: the serverless driver rewrites the
// first host label to "api." and always fetches https://api.localtest.me/sql
// (port in the URI is ignored); TCP pg clients honor :5433 (pg-tls-front).
export const URI_HOST = "db.localtest.me";
export const URI_PORT = 5433;

export const adminPool = new pg.Pool({
  host: PG_HOST,
  port: PG_PORT,
  user: PG_ADMIN_USER,
  database: "postgres",
  max: 3,
});

const ident = (name) => {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
};

export async function ensureSimRoles() {
  for (const [role, password, options] of [
    [SIM_ROLE, SIM_ROLE_PASSWORD, "CREATEDB"],
    [SIM_AUTH_ROLE, SIM_AUTH_ROLE_PASSWORD, ""],
  ]) {
    const { rows } = await adminPool.query(
      "SELECT 1 FROM pg_roles WHERE rolname = $1",
      [role],
    );
    if (rows.length === 0) {
      await adminPool.query(
        `CREATE ROLE ${ident(role)} LOGIN PASSWORD '${password}' ${options}`,
      );
    }
  }
}

// Runs fn with a superuser connection to one branch database.
export async function withAdminClient(dbName, fn) {
  const client = new pg.Client({
    host: PG_HOST,
    port: PG_PORT,
    user: PG_ADMIN_USER,
    database: dbName,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Gives the neon_auth schema of the connected database, and the tables and
// views in it, to `role`. Indexes and owned sequences follow their tables. The
// schema goes first: a table's new owner needs CREATE on its schema.
export async function setNeonAuthOwner(client, role) {
  await client.query(`
    DO $$
    DECLARE rel record;
    BEGIN
      IF to_regnamespace('neon_auth') IS NULL THEN RETURN; END IF;
      ALTER SCHEMA neon_auth OWNER TO ${ident(role)};
      FOR rel IN
        SELECT c.oid::regclass AS name,
          CASE c.relkind WHEN 'v' THEN 'VIEW'
            WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END AS kind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'neon_auth' AND c.relkind IN ('r', 'p', 'v', 'm')
          AND c.relowner <> '${role}'::regrole
      LOOP
        EXECUTE format('ALTER %s %s OWNER TO %I', rel.kind, rel.name, '${role}');
      END LOOP;
    END $$`);
}

// Sets up the connected database's neon_auth schema the way real Neon Auth
// leaves it: owned by the auth role, with the app role limited to
// NEON_AUTH_APP_PRIVILEGES on its tables, including ones the auth role creates
// later. Idempotent. It also converts databases from before this model, such as
// durable snapshots, whose neon_auth objects the app role owns.
export async function prepareNeonAuthSchema(client) {
  await client.query(
    `CREATE SCHEMA IF NOT EXISTS neon_auth AUTHORIZATION ${ident(SIM_AUTH_ROLE)}`,
  );
  await setNeonAuthOwner(client, SIM_AUTH_ROLE);
  const app = ident(SIM_ROLE);
  await client.query(`
    REVOKE ALL ON SCHEMA neon_auth FROM ${app};
    GRANT USAGE ON SCHEMA neon_auth TO ${app};
    REVOKE ALL ON ALL TABLES IN SCHEMA neon_auth FROM ${app};
    GRANT ${NEON_AUTH_APP_PRIVILEGES} ON ALL TABLES IN SCHEMA neon_auth TO ${app};
    ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(SIM_AUTH_ROLE)} IN SCHEMA neon_auth
      GRANT ${NEON_AUTH_APP_PRIVILEGES} ON TABLES TO ${app};`);
}

export async function terminateConnections(dbName) {
  await adminPool.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [dbName],
  );
}

export async function createDatabase(dbName, { template } = {}) {
  if (template) {
    await terminateConnections(template);
    await adminPool.query(
      `CREATE DATABASE ${ident(dbName)} OWNER ${ident(SIM_ROLE)} TEMPLATE ${ident(template)}`,
    );
  } else {
    await adminPool.query(
      `CREATE DATABASE ${ident(dbName)} OWNER ${ident(SIM_ROLE)}`,
    );
  }
}

export async function dropDatabase(dbName) {
  await terminateConnections(dbName);
  await adminPool.query(`DROP DATABASE IF EXISTS ${ident(dbName)}`);
}

export async function listSimDatabases() {
  const { rows } = await adminPool.query(
    `SELECT datname FROM pg_database WHERE datname LIKE 'sim\\_%'`,
  );
  return rows.map((r) => r.datname);
}

// ---------------------------------------------------------------------------
// Registry

const now = () => new Date().toISOString();

export const state = {
  projects: new Map(), // projectId -> project record
  snapshots: new Map(), // label -> { projectId, branchId, sourceDb, createdAt }
};

export function newProject(name, orgId) {
  const pid = `simproj-${crypto.randomBytes(4).toString("hex")}`;
  const project = {
    id: pid,
    name,
    org_id: orgId ?? "sim-org",
    region_id: "sim-local-1",
    platform_id: "sim",
    created_at: now(),
    updated_at: now(),
    branches: new Map(), // branchId -> branch record
    auth: new Map(), // branchId -> { createdAt }
    emailPasswordConfig: new Map(), // branchId -> config
  };
  state.projects.set(pid, project);
  return project;
}

export function newBranch(project, { name, parentId, isDefault }) {
  const short = crypto.randomBytes(3).toString("hex");
  const bid = `br-${name}-${short}`;
  const dbName = `sim_${project.id.replace("simproj-", "")}_${name}_${short}`;
  const branch = {
    id: bid,
    name,
    project_id: project.id,
    parent_id: parentId,
    default: Boolean(isDefault),
    db: dbName,
    created_at: now(),
    updated_at: now(),
  };
  project.branches.set(bid, branch);
  return branch;
}

export function findProject(pid) {
  return state.projects.get(pid);
}

export function connectionUriFor(dbName) {
  return `postgresql://${SIM_ROLE}:${SIM_ROLE_PASSWORD}@${URI_HOST}:${URI_PORT}/${dbName}?sslmode=require`;
}

export function branchWire(branch) {
  const { db: _db, ...wire } = branch;
  return wire;
}
