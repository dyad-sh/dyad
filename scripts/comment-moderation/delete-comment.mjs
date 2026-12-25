import fs from "node:fs";
import { pathToFileURL } from "node:url";

// GitHub emails new comments to subscribers, so deleting one does not take the
// command out of their inbox.
export const WARNING =
  "We removed a comment here that tried to get readers to run or download something malicious. If you received it by email, please don't follow its instructions. If you already did, disconnect that computer from the internet, scan it for malware, and change your passwords from another device.";

/**
 * Delete the comment that was classified, then warn the issue's readers.
 * Returns false when the comment is already gone or no longer has the text that
 * was classified; an edit starts its own moderation run.
 */
export async function deleteComment({
  event,
  repository,
  token,
  reason,
  fetchImpl = fetch,
  log = console.log,
}) {
  const { comment, issue } = event;
  const api = async (pathname, options = {}) => {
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

  const commentPath = `issues/comments/${comment.id}`;
  const current = await api(commentPath);
  if (!current || (await current.json()).body !== comment.body) {
    log("Comment is gone or was edited since it was classified; skipping.");
    return false;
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
  if (!(await api(commentPath, { method: "DELETE" }))) {
    log("Comment was already deleted.");
    return false;
  }
  const posted = await api(`issues/${issue.number}/comments`, {
    method: "POST",
    body: JSON.stringify({ body: WARNING }),
  });
  if (!posted)
    throw new Error("Deleted the comment but could not post a warning");
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await deleteComment({
    event: JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN,
    reason: process.env.REASON,
  });
}
