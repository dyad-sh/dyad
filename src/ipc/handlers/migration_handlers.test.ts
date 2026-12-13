import { beforeEach, describe, expect, it, vi } from "vitest";

import { isDyadError } from "@/errors/dyad_error";
import { __resetForTests } from "../utils/migration_plan_store";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, params: any) => Promise<any>>(),
  fingerprintNeonSchema: vi.fn<(url: string) => Promise<string>>(),
  getProductionBranchId: vi.fn(),
  executeNeonStatementsInTransaction: vi.fn(),
}));

vi.mock("./base", () => ({
  createTypedHandler: (contract: any, fn: any) => {
    mocks.handlers.set(contract.channel, fn);
  },
}));
vi.mock("../utils/migration_utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/migration_utils")>()),
  prepareMigrationContext: async () => ({
    projectId: "project",
    devBranchId: "br-dev",
    prodBranchId: "br-prod",
    devUri: "postgresql://dev",
    prodUri: "postgresql://prod",
  }),
  generateNeonMigrationStatements: async () => [
    { sql: 'CREATE TABLE "drafts" ("id" serial)', type: "additive" },
  ],
  fingerprintNeonSchema: mocks.fingerprintNeonSchema,
}));
vi.mock("../utils/neon_utils", () => ({
  getAppWithNeonBranch: async () => ({
    appData: { neonProjectId: "project" },
    branchId: "br-dev",
  }),
  getProductionBranchId: mocks.getProductionBranchId,
}));
vi.mock("../../neon_admin/neon_context", () => ({
  getConnectionUri: async ({ branchId }: { branchId: string }) =>
    branchId === "br-prod" ? "postgresql://prod" : `postgresql://${branchId}`,
  executeNeonStatementsInTransaction: mocks.executeNeonStatementsInTransaction,
}));

import { registerMigrationHandlers } from "./migration_handlers";

registerMigrationHandlers();
const preview = () =>
  mocks.handlers.get("migration:preview")!(null, { appId: 1 });
const migrate = (migrationId: string) =>
  mocks.handlers.get("migration:migrate")!(null, { appId: 1, migrationId });

describe("migration:migrate production drift guard", () => {
  beforeEach(() => {
    __resetForTests();
    mocks.fingerprintNeonSchema.mockReset();
    mocks.executeNeonStatementsInTransaction.mockReset();
    mocks.getProductionBranchId
      .mockReset()
      .mockResolvedValue({ branchId: "br-prod", updatedAt: "unchanged" });
  });

  it("applies the plan when production's schema is the one previewed", async () => {
    mocks.fingerprintNeonSchema.mockResolvedValue("schema-a");
    const { migrationId } = await preview();

    await expect(migrate(migrationId)).resolves.toEqual({ success: true });

    expect(mocks.fingerprintNeonSchema.mock.calls).toEqual([
      ["postgresql://prod"],
      ["postgresql://prod"],
    ]);
    expect(mocks.executeNeonStatementsInTransaction).toHaveBeenCalledWith({
      projectId: "project",
      branchId: "br-prod",
      statements: ['CREATE TABLE "drafts" ("id" serial)'],
    });
  });

  it("refuses the plan, running no SQL, once production's schema changed", async () => {
    // Neon's updated_at stays the same: SQL doesn't advance it.
    mocks.fingerprintNeonSchema
      .mockResolvedValueOnce("schema-a")
      .mockResolvedValueOnce("schema-b");
    const { migrationId } = await preview();

    const error = await migrate(migrationId).catch((e: unknown) => e);

    expect(isDyadError(error)).toBe(true);
    expect((error as Error).message).toMatch(
      /production database changed since this migration was previewed/,
    );
    expect(mocks.executeNeonStatementsInTransaction).not.toHaveBeenCalled();
  });

  it("refuses without reading the schema when the default branch changed", async () => {
    mocks.fingerprintNeonSchema.mockResolvedValue("schema-a");
    const { migrationId } = await preview();
    mocks.getProductionBranchId.mockResolvedValue({
      branchId: "br-other",
      updatedAt: "unchanged",
    });

    await expect(migrate(migrationId)).rejects.toThrow(
      /production database changed since this migration was previewed/,
    );
    expect(mocks.fingerprintNeonSchema).toHaveBeenCalledTimes(1);
    expect(mocks.executeNeonStatementsInTransaction).not.toHaveBeenCalled();
  });
});
