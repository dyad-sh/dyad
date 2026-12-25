import fs from "node:fs";
import { pathToFileURL } from "node:url";

// GitHub emails new comments to subscribers, so deleting or editing one does not
// take the command out of their inbox. The wording has to be true either way.
export const WARNING =
  "A comment posted here tried to get readers to run or download something malicious. If you received it by email, please don't follow its instructions. If you already did, disconnect that computer from the internet, scan it for malware, and change your passwords from another device.";

const WARNING_ATTEMPTS = 3;

/**
 * Handle a comment that was classified as malicious: delete it if it still has
 * the text that was classified, and make sure the issue's readers are warned
 * either way. An edited comment is left to the run that its edit started.
 */
export async function deleteComment({
  event,
  repository,
  token,
  reason,
  fetchImpl = fetch,
  log = console.log,
  retryDelayMs = 5_000,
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
  const unchanged =
    current !== null && (await current.json()).body === comment.body;

  // Deletion can't be undone, so keep what is needed to review the decision.
  // JSON keeps the untrusted text on one line, where it can't start a workflow
  // command.
  log(
    `${unchanged ? "Deleting comment" : "Comment is already gone or edited, only warning"}: ${JSON.stringify(
      {
        id: comment.id,
        issue: issue.number,
        author: comment.user.login,
        reason,
        body: comment.body,
      },
    )}`,
  );
  if (unchanged) await api(commentPath, { method: "DELETE" });

  // Every malicious version of a comment gets its own run. One warning after
  // this version appeared is enough, so repeated edits can't flood the issue.
  const warningsPath = `issues/${issue.number}/comments`;
  const alreadyWarned = async () => {
    const response = await api(
      `${warningsPath}?since=${comment.updated_at}&per_page=100`,
    );
    if (!response) throw new Error("Issue not found");
    return (await response.json()).some(
      ({ user, body, created_at }) =>
        // Only a bot's, or attackers could post the text to suppress ours.
        user?.type === "Bot" &&
        body === WARNING &&
        created_at >= comment.updated_at,
    );
  };

  for (let attempt = 1; ; attempt++) {
    try {
      if (await alreadyWarned()) {
        log("Readers have already been warned; not posting again.");
        return;
      }
      const posted = await api(warningsPath, {
        method: "POST",
        body: JSON.stringify({ body: WARNING }),
      });
      if (!posted) throw new Error("Issue not found");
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
  await deleteComment({
    event: JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GITHUB_TOKEN,
    reason: process.env.REASON,
  });
}
