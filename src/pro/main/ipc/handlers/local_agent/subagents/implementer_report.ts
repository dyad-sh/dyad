/** Asks an Implementer that ended without any text for its report. */
export const REPORT_REQUEST =
  "Your last reply had no text. Do not start new work. Write your final report now: every file you changed, the checks you ran and their results, each MUST HOLD item, and anything unfinished.";

/**
 * Picks an Implementer's report. A model can use its last allowed step on a
 * tool call, or end its turn without text. Neither means the work failed, so
 * check the step limit before treating empty text as a missing report.
 *
 * Returns empty text only if the model also leaves the report request empty.
 */
export async function resolveImplementerReport(params: {
  stepTexts: string[];
  maxSteps: number;
  requestReport: () => Promise<string>;
}): Promise<{ text: string; hitStepLimit: boolean }> {
  const { stepTexts, maxSteps, requestReport } = params;
  const hitStepLimit = stepTexts.length >= maxSteps;
  const finalText = stepTexts.at(-1) ?? "";
  if (finalText.trim()) return { text: finalText, hitStepLimit };

  if (hitStepLimit) {
    const lastUpdate = stepTexts.filter((text) => text.trim()).at(-1);
    const notice = `Stopped after ${maxSteps} model steps without a final report. Inspect the diff to see what was changed.`;
    return {
      text: lastUpdate
        ? `${notice}\n\nLast progress update:\n${lastUpdate}`
        : notice,
      hitStepLimit,
    };
  }

  return { text: await requestReport(), hitStepLimit };
}
