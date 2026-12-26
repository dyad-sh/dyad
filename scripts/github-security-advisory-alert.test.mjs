import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./github-security-advisory-alert.mjs";

test("emails linked advisories from both states and all pages", async (t) => {
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  process.env = {
    GITHUB_TOKEN: "test",
    GITHUB_REPOSITORY: "org/repo",
    MAILGUN_API_KEY: "test",
    MAILGUN_DOMAIN: "example.org",
    MAILGUN_FROM_EMAIL: "alerts@example.org",
    SECURITY_ADVISORY_ALERT_EMAILS: "team@example.org",
  };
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
