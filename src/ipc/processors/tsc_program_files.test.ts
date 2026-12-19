import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findFilesOutsideTypeScriptProgram } from "./tsc";

const typescriptPackage = path.dirname(
  createRequire(import.meta.url).resolve("typescript/package.json"),
);

// Runs the repository's own TypeScript, as the app's local install.
describe("findFilesOutsideTypeScriptProgram", { timeout: 30_000 }, () => {
  let appPath: string;

  beforeEach(async () => {
    appPath = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "dyad-ts-program-")),
    );
    await fs.mkdir(path.join(appPath, "node_modules"));
    await fs.symlink(
      typescriptPackage,
      path.join(appPath, "node_modules", "typescript"),
      "junction",
    );
    await fs.mkdir(path.join(appPath, "src"));
    await fs.writeFile(
      path.join(appPath, "src", "App.ts"),
      "export const value: string = 123;\n",
    );
  });

  afterEach(async () => {
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it("reports every file when a solution-style tsconfig checks none", async () => {
    await fs.writeFile(
      path.join(appPath, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.web.json" }],
      }),
    );
    await fs.writeFile(
      path.join(appPath, "tsconfig.web.json"),
      JSON.stringify({
        compilerOptions: { composite: true, strict: true },
        include: ["src"],
      }),
    );
    expect(
      await findFilesOutsideTypeScriptProgram({
        appPath,
        files: ["src/App.ts"],
      }),
    ).toEqual(["src/App.ts"]);
  });

  it("reports only the files the program leaves out", async () => {
    await fs.writeFile(
      path.join(appPath, "tsconfig.app.json"),
      JSON.stringify({ include: ["src"], exclude: ["src/legacy"] }),
    );
    expect(
      await findFilesOutsideTypeScriptProgram({
        appPath,
        files: ["src/App.ts", "src/legacy/Old.ts"],
      }),
    ).toEqual(["src/legacy/Old.ts"]);
  });
});
