import { describe, expect, it } from "vitest";
import {
  SECTION_IDS,
  SETTING_IDS,
  SETTINGS_SEARCH_INDEX,
} from "./settingsSearchIndex";

describe("SETTINGS_SEARCH_INDEX", () => {
  it("describes shared Build and Agent permissions", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SECTION_IDS.agentPermissions,
      ),
    ).toEqual({
      id: SECTION_IDS.agentPermissions,
      label: "Build and Agent Permissions",
      description: "Configure permissions for Build and Agent built-in tools",
      keywords: [
        "build",
        "agent",
        "permissions",
        "tools",
        "approve",
        "allow",
        "consent",
      ],
      sectionId: SECTION_IDS.agentPermissions,
      sectionLabel: "Build and Agent Permissions",
    });
  });

  it("includes the cloud sandbox experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableCloudSandbox,
      ),
    ).toEqual({
      id: SETTING_IDS.enableCloudSandbox,
      label: "Enable Cloud Sandbox (Pro)",
      description:
        "Run your app on the Cloud for a more secure runtime that uses fewer local system resources",
      keywords: [
        "cloud",
        "sandbox",
        "runtime",
        "experiment",
        "pro",
        "credits",
        "secure",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the multi-window experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableMultiWindow,
      ),
    ).toEqual({
      id: SETTING_IDS.enableMultiWindow,
      label: "Enable multiple windows",
      description:
        'Show the experimental "Open in New Window" action in app context menus',
      keywords: [
        "window",
        "multiple",
        "multi-window",
        "app",
        "context menu",
        "experiment",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the run-tests-in-preview experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableTestRunInPreview,
      ),
    ).toEqual({
      id: SETTING_IDS.enableTestRunInPreview,
      label: "Run tests in preview panel",
      description:
        "Send the Tests panel's headed runs to a native browser view inside the preview panel so you can watch them",
      keywords: [
        "tests",
        "preview",
        "playwright",
        "cdp",
        "debugging",
        "native",
        "webcontentsview",
        "experiment",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the whole-project TypeScript experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.runTypeScriptForWholeProject,
      ),
    ).toEqual({
      id: SETTING_IDS.runTypeScriptForWholeProject,
      label: "Run TypeScript for whole project",
      description:
        "Make the local agent's type-check tool report diagnostics for the whole project instead of selected paths",
      keywords: [
        "typescript",
        "type check",
        "project",
        "agent",
        "tool",
        "diagnostics",
        "experiment",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the block unsafe npm packages experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.blockUnsafeNpmPackages,
      ),
    ).toEqual({
      id: SETTING_IDS.blockUnsafeNpmPackages,
      label: "Block unsafe npm packages",
      description: "Uses socket.dev to detect unsafe packages and blocks them",
      keywords: ["socket", "npm", "firewall", "package", "unsafe", "security"],
      sectionId: SECTION_IDS.advanced,
      sectionLabel: "Advanced",
    });
  });

  it("includes the pnpm upgrade warning experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enablePnpmMinimumReleaseAgeWarning,
      ),
    ).toEqual({
      id: SETTING_IDS.enablePnpmMinimumReleaseAgeWarning,
      label: "Enable pnpm upgrade warning",
      description:
        "Show the pnpm release-age warning toast and one-click pnpm upgrade action",
      keywords: [
        "pnpm",
        "npm",
        "package",
        "release",
        "warning",
        "toast",
        "upgrade",
        "experiment",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the sandbox script execution setting", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableSandboxScriptExecution,
      ),
    ).toEqual({
      id: SETTING_IDS.enableSandboxScriptExecution,
      label: "Enable sandbox script execution",
      description:
        "Allow local-agent attachment scripts to inspect files with execute_sandbox_script",
      keywords: [
        "script",
        "scripts",
        "sandbox",
        "attachments",
        "mustard",
        "agent",
      ],
      sectionId: SECTION_IDS.advanced,
      sectionLabel: "Advanced",
    });
  });

  it("includes the MCP tool search setting", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableMcpToolSearch,
      ),
    ).toEqual({
      id: SETTING_IDS.enableMcpToolSearch,
      label: "Enable MCP tool search",
      description:
        "When many MCP tools are enabled, let the agent search for the tools on demand instead of listing every tool in its context. Requires sandbox script execution",
      keywords: ["mcp", "search", "tools", "agent", "sandbox", "context"],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the advanced sub-agents experiment", () => {
    expect(
      SETTINGS_SEARCH_INDEX.find(
        (item) => item.id === SETTING_IDS.enableAdvancedSubagents,
      ),
    ).toEqual({
      id: SETTING_IDS.enableAdvancedSubagents,
      label: "Advanced sub-agents",
      description: "Let Agent manage and message existing sub-agent threads",
      keywords: [
        "sub-agent",
        "advanced",
        "agent",
        "list",
        "wait",
        "cancel",
        "message",
        "follow-up",
        "pro",
      ],
      sectionId: SECTION_IDS.experiments,
      sectionLabel: "Experiments",
    });
  });

  it("includes the Supabase Edge Function log polling setting", () => {
    const item = SETTINGS_SEARCH_INDEX.find(
      (entry) => entry.id === SETTING_IDS.autoFetchSupabaseEdgeFunctionLogs,
    );
    expect(item).toMatchObject({
      label: "Automatically fetch Supabase Edge Function logs",
      sectionId: SECTION_IDS.integrations,
      sectionLabel: "Integrations",
    });
    expect(item?.description).toContain("on demand");
    expect(item?.description).toContain("Supabase log quota");
    expect(item?.keywords).toEqual(
      expect.arrayContaining(["supabase", "logs", "polling", "quota"]),
    );
  });
});
