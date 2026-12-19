import { describe, it, expect } from "vitest";
import type { SessionDebugBundle } from "@/ipc/types";
import { applySessionBundleChoices } from "./sessionBundleChoices";

const topProcesses = {
  captured: true,
  reason: "memory pressure detected",
  processes: [{ pid: 90, rssKb: 1024, command: "Slack" }],
};

const bundle = {
  schemaVersion: 1,
  memoryDiagnostics: { collectedAt: "now", topProcesses },
  otherPrograms: { sampledAt: 1, intervalSeconds: 300, topByCpu: [] },
  crashDumps: { dumps: [] },
} as unknown as SessionDebugBundle;

describe("applySessionBundleChoices", () => {
  it("keeps everything when every box is ticked", () => {
    expect(
      applySessionBundleChoices(bundle, {
        includeCrashDumps: true,
        includeOtherPrograms: true,
      }),
    ).toEqual(bundle);
  });

  it("removes other programs, including the memory list", () => {
    const result = applySessionBundleChoices(bundle, {
      includeCrashDumps: true,
      includeOtherPrograms: false,
    });
    expect(result).not.toHaveProperty("otherPrograms");
    expect(result.memoryDiagnostics?.topProcesses).toEqual({
      captured: false,
      reason: "left out by the reporter",
    });
    expect(result.crashDumps).toEqual({ dumps: [] });
  });

  it("removes crash dumps on their own", () => {
    const result = applySessionBundleChoices(bundle, {
      includeCrashDumps: false,
      includeOtherPrograms: true,
    });
    expect(result).not.toHaveProperty("crashDumps");
    expect(result.otherPrograms).toEqual(bundle.otherPrograms);
    expect(result.memoryDiagnostics?.topProcesses).toEqual(topProcesses);
  });
});
