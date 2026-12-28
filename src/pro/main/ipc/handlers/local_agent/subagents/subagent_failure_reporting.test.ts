import { expect, it } from "vitest";

import {
  projectSubagentFailureText,
  projectSubagentThreadErrorForRenderer,
} from "./subagent_failure_reporting";

it("sanitizes only actual failure thread errors at the renderer boundary", () => {
  const longNotice = `Partial review:\n${"src/example.ts\n".repeat(200)}`;

  expect(projectSubagentThreadErrorForRenderer("partial", longNotice)).toBe(
    longNotice,
  );
  expect(
    projectSubagentThreadErrorForRenderer("failed", longNotice)?.length,
  ).toBeLessThanOrEqual(1_200);
});

it("redacts sensitive provider errors", () => {
  const text = projectSubagentFailureText(
    "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz at /Users/alice/private/app",
  )?.displayText;
  expect(text).not.toContain("ghp_");
  expect(text).not.toContain("alice");
  expect(
    projectSubagentFailureText("Ordinary provider failure")?.displayText,
  ).toBe("Ordinary provider failure");
});
