import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { deleteComment, WARNING } from "./delete-comment.mjs";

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
async function run(responses) {
  const calls = [];
  const logs = [];
  const result = deleteComment({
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

const noWarnings = { json: [] };
const listWarnings = [
  "GET",
  "issues/42/comments?since=2026-12-25T18:00:00Z&per_page=100",
  undefined,
];
const unchanged = { json: { body: event.comment.body } };
const warning = [
  "POST",
  "issues/42/comments",
  JSON.stringify({ body: WARNING }),
];

test("deletes the comment, then warns readers", async () => {
  const { result, calls, logs } = await run({
    GET: [unchanged, noWarnings],
    DELETE: [{ status: 204 }],
    POST: [{ status: 201 }],
  });
  await result;
  assert.deepEqual(calls, [
    ["GET", "issues/comments/7", undefined],
    ["DELETE", "issues/comments/7", undefined],
    listWarnings,
    warning,
  ]);
  assert.ok(logs.every((line) => !line.includes("\n")));
});

for (const [name, get] of [
  ["was edited after classification", { json: { body: "harmless" } }],
  ["is already gone", { status: 404 }],
]) {
  test(`only warns when the comment ${name}`, async () => {
    const { result, calls } = await run({
      GET: [get, noWarnings],
      POST: [{ status: 201 }],
    });
    await result;
    assert.deepEqual(calls, [
      ["GET", "issues/comments/7", undefined],
      listWarnings,
      warning,
    ]);
  });
}

for (const [name, existing, posts] of [
  ["skips the warning when the bot already posted one", {}, 0],
  [
    "warns again when the last warning is older than this version",
    { created_at: "2026-12-25T17:59:59Z" },
    1,
  ],
  [
    "ignores a warning that a user posted to suppress ours",
    { user: { type: "User" } },
    1,
  ],
]) {
  test(name, async () => {
    const { result, calls } = await run({
      GET: [
        unchanged,
        {
          json: [
            {
              user: { type: "Bot" },
              body: WARNING,
              created_at: "2026-12-25T18:01:00Z",
              ...existing,
            },
          ],
        },
      ],
      DELETE: [{ status: 204 }],
      POST: [{ status: 201 }],
    });
    await result;
    assert.equal(calls.filter(([method]) => method === "DELETE").length, 1);
    assert.equal(calls.filter(([method]) => method === "POST").length, posts);
  });
}

test("retries the warning without deleting again", async () => {
  const { result, calls } = await run({
    GET: [unchanged, noWarnings],
    DELETE: [{ status: 204 }],
    POST: [{ status: 502 }, { status: 201 }],
  });
  await result;
  assert.deepEqual(
    calls.map(([method]) => method),
    ["GET", "DELETE", "GET", "POST", "GET", "POST"],
  );
});

test("fails visibly when the warning can't be posted", async () => {
  const { result, calls } = await run({
    GET: [unchanged, noWarnings],
    DELETE: [{ status: 204 }],
    POST: [{ status: 502 }],
  });
  await assert.rejects(result, /Could not post the warning/);
  assert.equal(calls.filter(([method]) => method === "POST").length, 3);
});

test("fails visibly when GitHub refuses the deletion", async () => {
  const { result, calls } = await run({
    GET: [unchanged, noWarnings],
    DELETE: [{ status: 403 }],
  });
  await assert.rejects(result, /DELETE issues\/comments\/7 failed: 403/);
  assert.ok(calls.every(([method]) => method !== "POST"));
});

test("edits cancel no check, and the job that reads untrusted text has no write access", () => {
  const { concurrency, jobs, permissions } = parse(
    fs.readFileSync(".github/workflows/comment-moderation.yml", "utf8"),
  );
  assert.equal(concurrency, undefined);
  assert.deepEqual(permissions, {});
  assert.deepEqual(jobs.classify.permissions, {});
  assert.ok(!JSON.stringify(jobs.classify).includes("PRIVATE_KEY"));
  assert.equal(jobs.delete.if, "needs.classify.outputs.malicious == 'true'");
});
