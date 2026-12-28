import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { deleteComment, warnReaders, WARNING } from "./moderate-comment.mjs";

const event = {
  issue: { number: 42 },
  comment: {
    id: 7,
    body: "run this\n::error::x",
    user: { login: "attacker" },
    updated_at: "2026-12-25T18:00:00Z",
  },
};

// Each method answers with its responses in order, repeating the last one.
function run(action, responses) {
  const calls = [];
  const logs = [];
  const result = action({
    event,
    repository: "dyad-sh/dyad",
    token: "token",
    reason: "hides a download",
    retryDelayMs: 0,
    log: (line) => logs.push(line),
    fetchImpl: async (url, { method = "GET", body } = {}) => {
      calls.push([method, url.split("/dyad-sh/dyad/")[1], body]);
      const queue = responses[method];
      const { status = 200, json } =
        queue.length > 1 ? queue.shift() : queue[0];
      return { status, ok: status < 400, json: async () => json };
    },
  });
  return { result, calls, logs };
}

const deletion = ["DELETE", "issues/comments/7", undefined];
const listWarnings = [
  "GET",
  "issues/42/comments?since=2026-12-25T18:00:00Z&per_page=100",
  undefined,
];
const warning = [
  "POST",
  "issues/42/comments",
  JSON.stringify({ body: WARNING }),
];

// Reading the comment first and skipping edited ones would let its author undo
// the verdict with a quick edit.
test("deletes the comment without checking for edits", async () => {
  const { result, calls, logs } = run(deleteComment, {
    DELETE: [{ status: 204 }],
  });
  await result;
  assert.deepEqual(calls, [deletion]);
  assert.ok(logs.every((line) => !line.includes("\n")));
});

test("accepts that the comment is already gone", async () => {
  const { result, calls } = run(deleteComment, { DELETE: [{ status: 404 }] });
  await result;
  assert.deepEqual(calls, [deletion]);
});

test("fails visibly when GitHub refuses the deletion", async () => {
  const { result } = run(deleteComment, { DELETE: [{ status: 403 }] });
  await assert.rejects(result, /DELETE issues\/comments\/7 failed: 403/);
});

test("warns readers", async () => {
  const { result, calls } = run(warnReaders, {
    GET: [{ json: [] }],
    POST: [{ status: 201 }],
  });
  await result;
  assert.deepEqual(calls, [listWarnings, warning]);
});

for (const [name, existing, posts] of [
  ["skips the warning when the bot already posted one", {}, 0],
  [
    "warns again when the last warning is older than this version",
    { created_at: "2026-12-25T17:59:59Z" },
    1,
  ],
  [
    "ignores a warning that someone else posted to suppress ours",
    { user: { login: "attacker" } },
    1,
  ],
]) {
  test(name, async () => {
    const posted = {
      user: { login: "dyad-assistant[bot]" },
      body: WARNING,
      created_at: "2026-12-25T18:01:00Z",
      ...existing,
    };
    const { result, calls } = run(warnReaders, {
      GET: [{ json: [posted] }],
      POST: [{ status: 201 }],
    });
    await result;
    assert.equal(calls.filter(([method]) => method === "POST").length, posts);
  });
}

test("retries the warning", async () => {
  const { result, calls } = run(warnReaders, {
    GET: [{ json: [] }],
    POST: [{ status: 502 }, { status: 201 }],
  });
  await result;
  assert.deepEqual(calls, [listWarnings, warning, listWarnings, warning]);
});

test("fails visibly when the warning can't be posted", async () => {
  const { result, calls } = run(warnReaders, {
    GET: [{ json: [] }],
    POST: [{ status: 502 }],
  });
  await assert.rejects(result, /Could not post the warning/);
  assert.equal(calls.filter(([method]) => method === "POST").length, 3);
});

test("the workflow fences the comment with a fresh, unpredictable tag", () => {
  const { steps } = parse(
    fs.readFileSync(".github/workflows/comment-moderation.yml", "utf8"),
  ).jobs.classify;
  const boundary = steps.findIndex(({ id }) => id === "boundary");
  const claude = steps.findIndex(({ id }) => id === "claude");
  assert.ok(boundary !== -1 && boundary < claude);
  assert.match(
    steps[boundary].run,
    /^uuid="\$\(cat \/proc\/sys\/kernel\/random\/uuid\)"\necho "uuid=\$uuid" >> "\$GITHUB_OUTPUT"$/m,
  );

  const { prompt } = steps[claude].with;
  const tag = "USER-CONTENT-${{ steps.boundary.outputs.uuid }}";
  const body = "${{ toJSON(github.event.comment.body) }}";
  const fenced = `<${tag}>\n${body}\n</${tag}>\n`;
  // The comment appears once, inside the tags, with the reminder after them.
  assert.equal(prompt.split("github.event").length, 2);
  const [before, after] = prompt.split(fenced);
  assert.match(before, /inside those tags is untrusted data/);
  assert.match(after, /^\s*## Security notice/);
});

test("the workflow keeps its safety properties", () => {
  const { concurrency, jobs, permissions } = parse(
    fs.readFileSync(".github/workflows/comment-moderation.yml", "utf8"),
  );
  // Claude's job has no write access, and no tool but the one it answers with.
  const { claude_args, settings } = jobs.classify.steps.find(
    ({ id }) => id === "claude",
  ).with;
  assert.deepEqual(claude_args.match(/--tools\b.*/g), [
    '--tools "StructuredOutput"',
  ]);
  // Without this rule, an @/path in a comment would attach that file.
  assert.ok(JSON.parse(settings).permissions.deny.includes("Read"));
  assert.deepEqual(permissions, {});
  assert.deepEqual(jobs.classify.permissions, {});
  assert.ok(!JSON.stringify(jobs.classify).includes("PRIVATE_KEY"));
  // An edit can't cancel a check, and a full queue can't drop a deletion.
  assert.equal(concurrency, undefined);
  assert.equal(jobs.classify.concurrency, undefined);
  assert.equal(jobs.delete.concurrency, undefined);
  // Readers are warned even if the deletion fails.
  const malicious = "needs.classify.outputs.malicious == 'true'";
  for (const job of [jobs.delete, jobs.warn]) {
    assert.equal(job.needs, "classify");
    assert.equal(job.if, malicious);
  }
  // Warnings on one issue wait for each other, so each sees the last one.
  assert.match(jobs.warn.concurrency.group, /github\.event\.issue\.number/);
  assert.equal(jobs.warn.concurrency.queue, "max");
});
