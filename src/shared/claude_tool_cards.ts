import { z } from "zod";

// Persist presentation data, never action tags or raw tool transcripts.
// The first seven kinds come from the retired prototype and stay readable for
// saved chats; the rest are produced by the native Claude Code harness.
export const claudeToolCardSchema = z.object({
  kind: z.enum([
    "read",
    "list",
    "write",
    "edit",
    "logs",
    "packages",
    "status",
    "shell",
    "search",
    "web",
    "task",
    "tool",
  ]),
  state: z.enum(["pending", "finished", "warning", "error", "aborted"]),
  title: z.string().optional(),
  path: z.string().optional(),
  startLine: z.string().optional(),
  endLine: z.string().optional(),
  summary: z.string().optional(),
  body: z.string().default(""),
  count: z.string().optional(),
  packages: z.string().optional(),
  blocks: z
    .array(z.object({ searchContent: z.string(), replaceContent: z.string() }))
    .optional(),
  /** Native tool name as Claude Code reported it (e.g. "Bash", "Grep"). */
  tool: z.string().optional(),
  /** Shell command, search pattern, web query/URL or subagent prompt. */
  subject: z.string().optional(),
  /** Steps a subagent took, newest last. */
  steps: z.array(z.string()).optional(),
});
export type ClaudeToolCard = z.infer<typeof claudeToolCardSchema>;

/** Card bodies Claude Code tools return can be whole files or command output;
 * text views keep only a short identifying line. */
const MAX_CARD_TEXT_CHARS = 200;

function firstLine(value: string | undefined): string {
  const line = (value ?? "").split("\n")[0].trim();
  if (line.length <= MAX_CARD_TEXT_CHARS) return line;
  const head = line.slice(0, MAX_CARD_TEXT_CHARS);
  // Do not cut an emoji (a surrogate pair) in half.
  const last = head.charCodeAt(head.length - 1);
  return `${last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head}…`;
}

/**
 * Plain-text form of a native Claude Code tool card (the escaped JSON inside
 * a `<dyad-claude-tool>` tag), for chat search, `read_chat` and copy.
 *
 * A message the user sent into a running turn ("Send now") keeps its full
 * text: those are the user's own words. Every other card is reduced to which
 * tool ran on which file or command, never its output. Returns `undefined`
 * when the content is not a card.
 */
export function claudeToolCardText(json: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const parsed = claudeToolCardSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const card = parsed.data;
  if (card.tool === "steer")
    return `[sent while Claude was working] ${card.body}`;
  const name = firstLine(card.title) || card.tool || card.kind;
  const path = firstLine(card.path);
  const subject = firstLine(card.subject);
  // A search names both what it looked for and where.
  const target =
    card.kind === "search" && subject && path
      ? `${subject} in ${path}`
      : path || subject;
  return target ? `[${name}: ${target}]` : `[${name}]`;
}
