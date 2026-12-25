import fs from "node:fs";
import { pathToFileURL } from "node:url";

// GitHub emails new comments to subscribers, so deleting or editing one does not
// take the command out of their inbox. The wording has to be true either way.
export const WARNING =
  "A comment posted here tried to get readers to run or download something malicious. If you received it by email, please don't follow its instructions. If you already did, disconnect that computer from the internet, scan it for malware, and change your passwords from another device.";

const BOT_LOGIN = "dyad-assistant[bot]";
const WARNING_ATTEMPTS = 3;

function createApi({ repository, token, fetchImpl = fetch }) {
  return async (pathname, options = {}) => {
    const response = await fetchImpl(
      `https://api.github.com/repos/${repository}/${pathname}`,
      {
        ...options,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "dyad-comment-moderation",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `GitHub API ${options.method ?? "GET"} ${pathname} failed: ${response.status}`,
      );
    }
    return response;
  };
}

/**
 * Delete a comment that was classified as malicious, if it still has the text
 * that was classified. An edited comment is left to the run its edit started.
 */
export async function deleteComment({
  event: { comment, issue },
  reason,
  log = console.log,
  ...github
}) {
  const api = createApi(github);
  const commentPath = `issues/comments/${comment.id}`;
  const current = await api(commentPath);
  if (!current || (await current.json()).body !== comment.body) {
    log("Comment is gone or was edited since it was classified; skipping.");
    return;
  }

  // Deletion can't be undone, so keep what is needed to review the decision.
  // JSON keeps the untrusted text on one line, where it can't start a workflow
  // command.
  log(
    `Deleting comment: ${JSON.stringify({
      id: comment.id,
      issue: issue.number,
      author: comment.user.login,
      reason,
      body: comment.body,
    })}`,
  );
  await api(commentPath, { method: "DELETE" });
}

/**
 * Warn the issue's readers, unless they were already warned after this version
 * of the comment appeared. Every malicious version gets its own run, so without
 * that check repeated edits would flood the issue.
 */
export async function warnReaders({
  event: { comment, issue },
  log = console.log,
  retryDelayMs = 5_000,
  ...github
}) {
  const api = createApi(github);
  const commentsPath = `issues/${issue.number}/comments`;
  const issueComments = async (query, options) => {
    const response = await api(commentsPath + query, options);
    if (!response) throw new Error("Issue not found");
    return response.json();
  };

  for (let attempt = 1; ; attempt++) {
    try {
      const recent = await issueComments(
        `?since=${comment.updated_at}&per_page=100`,
      );
      const alreadyWarned = recent.some(
        ({ user, body, created_at }) =>
          user?.login === BOT_LOGIN &&
          body === WARNING &&
          created_at >= comment.updated_at,
      );
      if (alreadyWarned) {
        log("Readers have already been warned; not posting again.");
        return;
      }
      await issueComments("", {
        method: "POST",
        body: JSON.stringify({ body: WARNING }),
      });
      return;
    } catch (error) {
      if (attempt === WARNING_ATTEMPTS) {
        throw new Error("Could not post the warning", { cause: error });
      }
      log(`Posting the warning failed, retrying: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const action = { delete: deleteComment, warn: warnReaders }[process.argv[2]];
  if (!action) throw new Error("Usage: moderate-comment.mjs <delete|warn>");
  await action({
    event: JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN,
    reason: process.env.REASON,
  });
}
