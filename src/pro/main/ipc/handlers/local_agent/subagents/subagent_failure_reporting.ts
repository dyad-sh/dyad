import type { SubagentThreadSummary } from "@/ipc/types";
import { safeGithubOpsErrorMessage } from "@/ipc/services/github_ops_safe_error";

const MAX_FAILURE_DETAIL_CHARS = 1_200;
const HIDDEN_FAILURE_DETAIL = "Failure details were hidden for privacy.";

export interface ProjectedFailureText {
  displayText: string;
}

/**
 * Stored sub-agent errors can contain arbitrary provider or tool output. Reuse
 * the main-process diagnostic sanitizer before crossing into chat/UI text.
 */
export function projectSubagentFailureText(
  value: string | null | undefined,
): ProjectedFailureText | null {
  const normalized = value
    ?.replaceAll(/\r\n?/g, "\n")
    .replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim();
  if (!normalized) return null;

  const sanitized = safeGithubOpsErrorMessage(
    new Error(normalized),
    HIDDEN_FAILURE_DETAIL,
  );
  const displayText =
    sanitized.length <= MAX_FAILURE_DETAIL_CHARS
      ? sanitized
      : `${sanitized.slice(0, MAX_FAILURE_DETAIL_CHARS - 14)}… [truncated]`;

  return { displayText };
}

export function projectSubagentThreadErrorForRenderer(
  status: SubagentThreadSummary["status"],
  error: string | null,
): string | null {
  if (status !== "failed" && status !== "entitlement_revoked") return error;
  return projectSubagentFailureText(error)?.displayText ?? null;
}
