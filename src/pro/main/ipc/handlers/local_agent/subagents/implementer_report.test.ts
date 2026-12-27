import { describe, expect, it, vi } from "vitest";
import { resolveImplementerReport } from "./implementer_report";

describe("resolveImplementerReport", () => {
  it("uses the final text without another request", async () => {
    const requestReport = vi.fn(async () => "unused");
    await expect(
      resolveImplementerReport({
        stepTexts: ["", "Changed src/a.ts."],
        maxSteps: 3,
        requestReport,
      }),
    ).resolves.toEqual({ text: "Changed src/a.ts.", hitStepLimit: false });
    expect(requestReport).not.toHaveBeenCalled();
  });

  it("falls back to the last progress update at the step limit", async () => {
    const requestReport = vi.fn(async () => "unused");
    const report = await resolveImplementerReport({
      stepTexts: ["Editing the form.", "", " "],
      maxSteps: 3,
      requestReport,
    });
    expect(report.hitStepLimit).toBe(true);
    expect(report.text).toContain("Stopped after 3 model steps");
    expect(report.text).toContain("Editing the form.");
    expect(requestReport).not.toHaveBeenCalled();
  });

  it("asks once for a report and leaves a second empty reply empty", async () => {
    const requestReport = vi.fn(async () => "");
    await expect(
      resolveImplementerReport({
        stepTexts: ["Editing the form.", ""],
        maxSteps: 3,
        requestReport,
      }),
    ).resolves.toEqual({ text: "", hitStepLimit: false });
    expect(requestReport).toHaveBeenCalledOnce();
  });
});
