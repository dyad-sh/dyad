import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { deleteComment, WARNING } from "./delete-comment.mjs";

const event = {
  issue: { number: 42 },
  comment: { id: 7, body: "run this\n::error::x", user: { login: "attacker" } },
};

async function run(responses) {
  const calls = [];
  const logs = [];
  const result = deleteComment({
    event,
    repository: "dyad-sh/dyad",
    token: "token",
    reason: "hides a download",
    log: (line) => logs.push(line),
    fetchImpl: async (url, { method = "GET", body } = {}) => {
      calls.push([method, url.split("/dyad-sh/dyad/")[1], body]);
      const { status = 200, json } = responses[method] ?? {};
      return { status, ok: status < 400, json: async () => json };
    },
  });
  return { result, calls, logs };
}

test("deletes the comment, then warns readers", async () => {
  const { result, calls, logs } = await run({
    GET: { json: { body: event.comment.body } },
    DELETE: { status: 204 },
    POST: { status: 201 },
  });
  assert.equal(await result, true);
  assert.deepEqual(calls, [
    ["GET", "issues/comments/7", undefined],
    ["DELETE", "issues/comments/7", undefined],
    ["POST", "issues/42/comments", JSON.stringify({ body: WARNING })],
  ]);
  assert.ok(logs.every((line) => !line.includes("\n")));
});

for (const [name, get] of [
  ["was edited after classification", { json: { body: "harmless" } }],
  ["is already gone", { status: 404 }],
]) {
  test(`leaves things alone when the comment ${name}`, async () => {
    const { result, calls } = await run({ GET: get });
    assert.equal(await result, false);
    assert.deepEqual(
      calls.map(([method]) => method),
      ["GET"],
    );
  });
}

test("does not claim a removal when GitHub refuses the deletion", async () => {
  const { result, calls } = await run({
    GET: { json: { body: event.comment.body } },
    DELETE: { status: 403 },
  });
  await assert.rejects(result, /DELETE issues\/comments\/7 failed: 403/);
  assert.ok(calls.every(([method]) => method !== "POST"));
});

test("the job that reads untrusted text has no write access", () => {
  const { jobs, permissions } = parse(
    fs.readFileSync(".github/workflows/comment-moderation.yml", "utf8"),
  );
  assert.deepEqual(permissions, {});
  assert.deepEqual(jobs.classify.permissions, {});
  assert.ok(!JSON.stringify(jobs.classify).includes("PRIVATE_KEY"));
  assert.equal(jobs.delete.if, "needs.classify.outputs.malicious == 'true'");
});
