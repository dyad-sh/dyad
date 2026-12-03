import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureNitroOnViteApp } from "./nitro_setup";

const { installPackagesMock } = vi.hoisted(() => ({
  installPackagesMock: vi.fn(),
}));

vi.mock("electron-log", () => ({
  default: {
    scope: () => ({
      error: vi.fn(),
    }),
  },
}));

vi.mock("@/ipc/processors/executeAddDependency", () => ({
  ExecuteAddDependencyError: class ExecuteAddDependencyError extends Error {
    warningMessages: string[] = [];
  },
  installPackages: installPackagesMock,
}));

describe("nitro_setup", () => {
  let appPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    installPackagesMock.mockResolvedValue({ warningMessages: [] });
    appPath = await fs.mkdtemp(path.join(os.tmpdir(), "nitro-setup-"));
    await fs.writeFile(
      path.join(appPath, "vite.config.ts"),
      `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";

export default defineConfig({
  plugins: [react()],
});
`,
      "utf8",
    );
  });

  afterEach(async () => {
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it("adds a start script in the manifest's own style", async () => {
    // Tabs and CRLF, which is what a manifest committed from another editor
    // looks like. Rewriting it as two-space LF turns a one-line addition into
    // a whole-file diff that churns every later merge.
    const manifest =
      [
        "{",
        '\t"name": "demo",',
        '\t"scripts": {',
        '\t\t"build": "vite build"',
        "\t}",
        "}",
      ].join("\r\n") + "\r\n";
    await fs.writeFile(path.join(appPath, "package.json"), manifest, "utf8");

    await ensureNitroOnViteApp(appPath);

    const written = await fs.readFile(
      path.join(appPath, "package.json"),
      "utf8",
    );
    expect(JSON.parse(written).scripts.start).toBe(
      "node .output/server/index.mjs",
    );
    expect(written).toContain("\r\n");
    expect(written).toContain('\t"scripts"');
    // No stray bare newlines left behind by the rewrite.
    expect(written.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("fails the conversion when the manifest cannot be read", async () => {
    // An earlier version of this test asserted the opposite and passed only
    // because it mocked installPackages away — installPackages is what reads
    // the manifest first, so a broken one stops the conversion there.
    //
    // Which is what this asserts: the mock reads the file the way the real
    // one does, so a manifest that parses gets past it and a broken one does
    // not. Rejecting unconditionally would prove nothing about the manifest.
    installPackagesMock.mockImplementation(async ({ appPath: dir }) => {
      JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
      return { warningMessages: [] };
    });
    await fs.writeFile(
      path.join(appPath, "package.json"),
      "{ not json",
      "utf8",
    );

    await expect(ensureNitroOnViteApp(appPath)).rejects.toThrow();

    // Left as it was found, rather than rewritten by a step that never ran.
    expect(await fs.readFile(path.join(appPath, "package.json"), "utf8")).toBe(
      "{ not json",
    );
  });

  it("installs jiti alongside nitro", async () => {
    await ensureNitroOnViteApp(appPath);

    expect(installPackagesMock).toHaveBeenCalledWith({
      packages: ["nitro", "jiti"],
      appPath,
    });
  });

  it("installs Nitro before adding its Vite plugin", async () => {
    let configDuringInstall = "";
    installPackagesMock.mockImplementation(async () => {
      configDuringInstall = await fs.readFile(
        path.join(appPath, "vite.config.ts"),
        "utf8",
      );
      return { warningMessages: [] };
    });

    await ensureNitroOnViteApp(appPath);

    expect(configDuringInstall).not.toContain('from "nitro/vite"');
    expect(
      await fs.readFile(path.join(appPath, "vite.config.ts"), "utf8"),
    ).toContain('from "nitro/vite"');
  });

  it("does not install Nitro when the Vite config cannot be patched", async () => {
    const viteConfigPath = path.join(appPath, "vite.config.ts");
    const unpatchable = `export default {
  plugins: [],
};
`;
    await fs.writeFile(viteConfigPath, unpatchable, "utf8");

    await expect(ensureNitroOnViteApp(appPath)).rejects.toThrow("defineConfig");

    expect(installPackagesMock).not.toHaveBeenCalled();
    expect(await fs.readFile(viteConfigPath, "utf8")).toBe(unpatchable);
  });

  it("leaves Vite config and package state unchanged when install fails", async () => {
    const viteConfigPath = path.join(appPath, "vite.config.ts");
    const packageJsonPath = path.join(appPath, "package.json");
    const originalViteConfig = await fs.readFile(viteConfigPath, "utf8");
    const originalPackageJson = '{"name":"demo"}\n';
    await fs.writeFile(packageJsonPath, originalPackageJson, "utf8");
    installPackagesMock.mockRejectedValue(new Error("install failed"));

    await expect(ensureNitroOnViteApp(appPath)).rejects.toThrow(
      "install failed",
    );

    expect(await fs.readFile(viteConfigPath, "utf8")).toBe(originalViteConfig);
    expect(await fs.readFile(packageJsonPath, "utf8")).toBe(
      originalPackageJson,
    );
  });
});
