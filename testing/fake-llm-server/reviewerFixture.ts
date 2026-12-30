// Keep the reviewer active long enough to observe the paused prompt queue.
export function matchReviewerFixture(userText: string) {
  if (
    !userText.includes("Review this exact diff.") ||
    !userText.includes("Return JSON only, with this exact shape:")
  ) {
    return null;
  }
  return {
    delayMs: 1_500,
    content: JSON.stringify({
      status: "no_findings",
      findings: [],
      summary: "No actionable defects found in the reviewed change.",
    }),
  };
}
