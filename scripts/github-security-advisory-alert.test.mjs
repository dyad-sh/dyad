import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test, { beforeEach } from "node:test";
import { main } from "./github-security-advisory-alert.mjs";

beforeEach((t) => {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = {
    GITHUB_STEP_SUMMARY: "summary",
    GITHUB_TOKEN: "test",
    GITHUB_REPOSITORY: "org/repo",
    MAILGUN_API_KEY: "test",
    MAILGUN_DOMAIN: "example.org",
    MAILGUN_FROM_EMAIL: "alerts@example.org",
    SECURITY_ADVISORY_ALERT_EMAILS: "team@example.org",
  };
  t.mock.method(fs, "appendFile", async () => {});
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  t.after(() => {
    const output = [console.log, console.error, fs.appendFile].flatMap((fn) =>
      fn.mock.calls.map((call) => call.arguments),
    );
    assert.doesNotMatch(
      JSON.stringify(output),
      /GHSA-|alice|eve|high|Draft title|Next page|tag|team@example.org|private-data/i,
    );
  });
});

test("emails linked advisories from both states and all pages", async (t) => {
  const messages = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") {
      messages.push(options.body);
      return new Response();
    }
    if (url.searchParams.get("state") === "draft") {
      return Response.json([
        {
          ghsa_id: "GHSA-draft",
          summary: "Draft title",
          author: { login: "maintainer" },
        },
      ]);
    }
    if (url.searchParams.has("page")) {
      return Response.json([{ ghsa_id: "GHSA-next", summary: "Next page" }]);
    }
    return Response.json(
      [
        {
          ghsa_id: "GHSA-first",
          summary: "A <tag> & more",
          severity: "high",
          author: { login: "editor" },
          credits: [
            { type: "reporter", login: "alice" },
            { type: "analyst", login: "bob" },
            { type: "reporter", login: "eve" },
          ],
        },
      ],
      { headers: { link: `<${url}&page=2>; rel="next"` } },
    );
  });

  await main();
  assert.equal(console.log.mock.callCount(), 1);
  assert.deepEqual(
    fs.appendFile.mock.calls.map((call) => call.arguments[1].trim()),
    [
      "Repository: `org/repo`",
      "Triage advisories: 2",
      "Draft advisories: 1",
      "Total open advisories in triage/draft: 3",
    ],
  );
  assert.equal(messages.length, 1);
  const html = messages[0].get("html");
  const text = messages[0].get("text");
  assert.match(html, /<table /);
  assert.match(html, /<td [^>]*>high<\/td>/);
  assert.match(html, /@alice, @eve/);
  assert.doesNotMatch(html, /@bob|@editor/);
  assert.ok(
    html.includes(
      '<a href="https://github.com/org/repo/security/advisories/GHSA-first">A &lt;tag&gt; &amp; more</a>',
    ),
  );
  assert.match(html, /Next page/);
  assert.match(html, /Unknown/);
  assert.match(html, /@maintainer \(author\)/);
  assert.match(
    text,
    /\[draft\] Unrated \| @maintainer \(author\) \| Draft title/,
  );
  assert.ok(
    text.includes("https://github.com/org/repo/security/advisories/GHSA-draft"),
  );
  assert.match(text, /Triage: 2\nDraft: 1/);
});

test("omits GitHub error bodies from failures", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("private-data", { status: 403 }),
  );
  await assert.rejects(main(), {
    message: "Failed to list triage security advisories: 403",
  });
});

test("omits malformed GitHub response excerpts", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("private-data"));
  await assert.rejects(main(), {
    message: "Unexpected triage advisories response shape",
  });
});

test("omits echoed email contents from Mailgun failures", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") {
      return new Response(options.body.toString(), { status: 400 });
    }
    return Response.json([{ ghsa_id: "GHSA-1234", summary: "private-data" }]);
  });
  await assert.rejects(main(), {
    message: "Failed to send advisory email: 400",
  });
});
