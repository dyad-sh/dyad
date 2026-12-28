import { describe, it, expect } from "vitest";
import {
  migrateStoredSettings,
  StoredUserSettingsSchema,
  UserSettingsSchema,
} from "@/lib/schemas";

const baseSettings = {
  selectedModel: { name: "auto", provider: "auto" },
  providerSettings: {},
  selectedTemplateId: "react",
  enableAutoUpdate: true,
  releaseChannel: "stable",
};

describe("StoredUserSettingsSchema maxConcurrentTestRuns", () => {
  it.each([1, 128])("keeps the valid limit %s", (maxConcurrentTestRuns) => {
    expect(
      StoredUserSettingsSchema.parse({ ...baseSettings, maxConcurrentTestRuns })
        .maxConcurrentTestRuns,
    ).toBe(maxConcurrentTestRuns);
  });

  it.each([0, 129, 2.5, "3"])(
    "drops the invalid limit %s without discarding other settings",
    (maxConcurrentTestRuns) => {
      const parsed = StoredUserSettingsSchema.parse({
        ...baseSettings,
        enableParallelTestRuns: true,
        maxConcurrentTestRuns,
      });
      expect(parsed.maxConcurrentTestRuns).toBeUndefined();
      expect(parsed.enableParallelTestRuns).toBe(true);
      expect(parsed.selectedTemplateId).toBe("react");
    },
  );

  it("still rejects an invalid limit sent as a settings update", () => {
    expect(
      UserSettingsSchema.partial().safeParse({ maxConcurrentTestRuns: 0 })
        .success,
    ).toBe(false);
    expect(
      UserSettingsSchema.partial().parse({ maxConcurrentTestRuns: 4 })
        .maxConcurrentTestRuns,
    ).toBe(4);
  });
});

// Pins that the lastKnownPerformance shape written by the performance
// monitor survives the validation parse in writeSettings, and that old
// records without the newer optional fields still parse.
describe("StoredUserSettingsSchema lastKnownPerformance", () => {
  it("preserves memory, activity, and peak fields through a parse", () => {
    const lastKnownPerformance = {
      timestamp: 1751500000000,
      memoryUsageMB: 400,
      cpuUsagePercent: 12.5,
      systemMemoryUsageMB: 8000,
      systemMemoryTotalMB: 16000,
      systemCpuPercent: 33,
      diskTotalMB: 476000,
      diskUsedMB: 401000,
      diskAvailableMB: 51000,
      heapUsedMB: 512,
      heapLimitMB: 4144,
      processWorkingSetsMB: { browser: 400, tab: 900, utility: 300 },
      activity: {
        activeStreams: 1,
        runningApps: 2,
        extractCodebase: true,
        tsUtilityProcess: null,
      },
      peakHeapUsedMB: 1024,
      peakHeapPct: 24.7,
      peakRssMB: 2048,
      peakProcessWorkingSetsMB: { browser: 900, tab: 2000, utility: 800 },
      peakActivity: {
        activeStreams: 2,
        runningApps: 3,
        extractCodebase: false,
        tsUtilityProcess: "tsc",
      },
      peakTimestamp: 1751499970000,
      commitLimitMB: 73728,
      commitAvailableMB: 12288,
      pagefileMode: "fixed",
      pagefileMaxMB: 8192,
      processCommitMB: { browser: 350, tab: 800, utility: 250 },
      uiRendererWorkingSetMB: 500,
      previewRendererWorkingSetMB: 400,
      uiRendererCommitMB: 450,
      previewRendererCommitMB: 350,
      mainExternalMB: 120,
      mainArrayBuffersMB: 40,
      rendererHeapUsedMB: 700,
      rendererHeapLimitMB: 4096,
      devServerCount: 2,
      devServerTotalMB: 1800,
      devServerMaxMB: 1200,
      devServerMaxProcessCount: 4,
      devServerSampledAt: 1751499800000,
    };

    const parsed = StoredUserSettingsSchema.parse({
      ...baseSettings,
      lastKnownPerformance,
    });

    expect(parsed.lastKnownPerformance).toEqual(lastKnownPerformance);
  });

  it("still accepts records without the new optional fields", () => {
    const parsed = StoredUserSettingsSchema.parse({
      ...baseSettings,
      lastKnownPerformance: {
        timestamp: 1751500000000,
        memoryUsageMB: 400,
      },
    });

    expect(parsed.lastKnownPerformance).toEqual({
      timestamp: 1751500000000,
      memoryUsageMB: 400,
    });
  });
});

describe("migrateStoredSettings", () => {
  it("retires Sidekick and drops the retired Implementer setting", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      selectedModel: { provider: "auto", name: "auto-sidekick" },
      enableImplementerSubagent: true,
      enableExplorerSubagent: true,
    });
    const migrated = migrateStoredSettings(stored);
    expect(migrated).not.toHaveProperty("enableImplementerSubagent");
    expect(migrated).toMatchObject({
      selectedModel: { provider: "auto", name: "auto" },
      enableExplorerSubagent: true,
    });
  });

  it.each([undefined, 25, 50, 100, 200, 500, 123])(
    "migrates only the old High tool call preset (saved limit %s)",
    (maxToolCallSteps) => {
      const stored = StoredUserSettingsSchema.parse({
        ...baseSettings,
        maxToolCallSteps,
      });
      const migrated = migrateStoredSettings(stored);
      expect(migrated.maxToolCallSteps).toBe(
        maxToolCallSteps === 200 ? 500 : maxToolCallSteps,
      );
      expect(migrateStoredSettings(migrated).maxToolCallSteps).toBe(
        migrated.maxToolCallSteps,
      );
    },
  );

  it("accepts and removes the deprecated native Git setting", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      enableNativeGit: false,
    });

    expect(migrateStoredSettings(stored)).not.toHaveProperty("enableNativeGit");
  });

  it("discards the deprecated global thinking budget", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      thinkingBudget: "high",
    });

    expect(migrateStoredSettings(stored)).not.toHaveProperty("thinkingBudget");
  });

  it("migrates rebuild consent to the renamed reinstall tool", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      agentToolConsents: {
        rebuild_app: "never",
        restart_app: "always",
      },
    });

    expect(migrateStoredSettings(stored).agentToolConsents).toMatchObject({
      reinstall_and_restart_app: "never",
      restart_app: "always",
    });
  });

  it("keeps an explicit consent for the renamed reinstall tool", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      agentToolConsents: {
        rebuild_app: "never",
        reinstall_and_restart_app: "always",
      },
    });

    expect(migrateStoredSettings(stored).agentToolConsents).toMatchObject({
      reinstall_and_restart_app: "always",
    });
  });

  it("does not migrate Build auto-approve into global Agent consent settings", () => {
    const stored = StoredUserSettingsSchema.parse({
      ...baseSettings,
      autoApproveChanges: false,
      agentToolConsents: { write_file: "never" },
    });

    expect(migrateStoredSettings(stored).agentToolConsents).toEqual({
      write_file: "never",
    });
  });

  it("preserves Agent defaults when legacy Build auto-approve is unset", () => {
    const stored = StoredUserSettingsSchema.parse(baseSettings);

    expect(migrateStoredSettings(stored).agentToolConsents).toBeUndefined();
  });
});
