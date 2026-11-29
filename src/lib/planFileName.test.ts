import { describe, expect, it } from "vitest";
import { planFileName } from "./planFileName";

const legacyPlan = {
  id: "chat-1-20260101",
  chatId: 1,
  title: "Add authentication",
  summary: "Email login",
  content: "Implementation steps",
};

const planOnScreen = (content: string) => ({
  title: "Add authentication",
  summary: "Email login",
  content,
});

describe("planFileName", () => {
  it("uses the saved slug, so a legacy file shows its real name", () => {
    expect(
      planFileName(1, legacyPlan, planOnScreen("Implementation steps")),
    ).toBe("chat-1-20260101.md");
  });

  it("uses the canonical name when the plan on screen is newer than the saved plan", () => {
    expect(planFileName(1, legacyPlan, planOnScreen("Newer steps"))).toBe(
      "chat-1-plan.md",
    );
    expect(planFileName(1, legacyPlan, undefined)).toBe("chat-1-plan.md");
  });

  it("uses the canonical name when a new plan changes only the title or summary", () => {
    const samePlan = planOnScreen("Implementation steps");
    expect(
      planFileName(1, legacyPlan, { ...samePlan, title: "Add sign-in" }),
    ).toBe("chat-1-plan.md");
    expect(
      planFileName(1, legacyPlan, { ...samePlan, summary: "Google login" }),
    ).toBe("chat-1-plan.md");
    expect(
      planFileName(1, null, { ...samePlan, summary: undefined }, legacyPlan),
    ).toBe("chat-1-plan.md");
  });

  it("falls back to the canonical name without a saved plan for this chat", () => {
    expect(planFileName(7, null, planOnScreen("Steps"))).toBe("chat-7-plan.md");
    expect(
      planFileName(
        7,
        { ...legacyPlan, id: "chat-3-plan", chatId: 3, content: "Steps" },
        planOnScreen("Steps"),
      ),
    ).toBe("chat-7-plan.md");
  });

  it("keeps the saved slug after the query cache drops the saved plan", () => {
    // usePlan does not refetch while the plan is in memory, so only the file
    // that the plan was loaded from still has the legacy slug.
    expect(
      planFileName(1, null, planOnScreen("Implementation steps"), legacyPlan),
    ).toBe("chat-1-20260101.md");
    expect(planFileName(1, null, planOnScreen("Newer steps"), legacyPlan)).toBe(
      "chat-1-plan.md",
    );
    expect(
      planFileName(2, null, planOnScreen("Implementation steps"), legacyPlan),
    ).toBe("chat-2-plan.md");
  });
});
