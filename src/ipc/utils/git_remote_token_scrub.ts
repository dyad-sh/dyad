import log from "electron-log";
import fs from "node:fs/promises";
import path from "node:path";
import { getDyadAppPath } from "@/paths/paths";
import { db } from "@/db";
import { apps } from "@/db/schema";
import { findCheckoutRootSync, resolveGitCommonDirSync } from "./git_dir";

const logger = log.scope("git_remote_token_scrub");

/**
 * Matches credentials embedded in a remote URL for one host, e.g.
 * https://<token>:x-oauth-basic@github.com/owner/repo.git
 * The lookahead ensures the host is exactly the one given, not a prefixed
 * host like github.company.com.
 *
 * `:` is deliberately not a terminator. The port is already part of `host`
 * when the managed instance has one, so allowing `:` to end the match would
 * make a portless `gitlab.example.com` also match `gitlab.example.com:8443` —
 * a different instance, whose credentials the user configured by hand.
 */
function embeddedCredentialsRegex(host: string): RegExp {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(https?:\\/\\/)[^@/\\s]+@${escaped}(?=[/\\s]|$)`, "g");
}

/**
 * The hosts Dyad manages credentials for on this app: github.com always, and
 * the GitLab instance the app is linked to, if any. Only those — a remote the
 * user configured by hand on some other host is theirs, credentials and all.
 */
export function managedRemoteHosts(app: {
  gitlabInstanceUrl: string | null;
}): string[] {
  const hosts = ["github.com"];
  if (app.gitlabInstanceUrl) {
    try {
      hosts.push(new URL(app.gitlabInstanceUrl).host);
    } catch {
      // An instance URL that does not parse cannot be in a remote URL either.
    }
  }
  return hosts;
}

/**
 * Removes access tokens that older Dyad versions embedded in remote URLs
 * (.git/config). Auth is now injected per-invocation via environment
 * variables, so a URL-embedded token is both unnecessary and a plaintext
 * credential sitting on disk. Run on app startup.
 */
export async function scrubTokensFromRemotes(): Promise<void> {
  try {
    const allApps = await db
      .select({ path: apps.path, gitlabInstanceUrl: apps.gitlabInstanceUrl })
      .from(apps);

    // Apps can share one repository config: an app in a subfolder of its
    // repository, or an imported linked worktree of another app's
    // repository. Scrub each config once, for every host any of its apps
    // manages, so no two writes race on the same file.
    const hostsByConfig = new Map<string, Set<string>>();
    for (const app of allApps) {
      const appPath = getDyadAppPath(app.path);
      // A missing app folder would make the ancestor search below find
      // whatever repository happens to contain its old location.
      const appStat = await fs.stat(appPath).catch(() => null);
      if (!appStat?.isDirectory()) continue;
      // The config is shared by every worktree, so resolve the common Git
      // directory of the checkout the app lives in rather than assuming
      // `<appPath>/.git` is a directory.
      const configPath = await fs
        .realpath(
          path.join(
            resolveGitCommonDirSync(findCheckoutRootSync(appPath) ?? appPath),
            "config",
          ),
        )
        .catch(() => null);
      if (!configPath) continue;
      const hosts = hostsByConfig.get(configPath) ?? new Set<string>();
      for (const host of managedRemoteHosts(app)) hosts.add(host);
      hostsByConfig.set(configPath, hosts);
    }

    const counts = await Promise.all(
      [...hostsByConfig].map(async ([configPath, hosts]) => {
        let original: string;
        try {
          original = await fs.readFile(configPath, "utf8");
        } catch {
          return 0;
        }

        let scrubbed = original;
        for (const host of hosts) {
          scrubbed = scrubbed.replace(
            embeddedCredentialsRegex(host),
            `$1${host}`,
          );
        }
        if (scrubbed === original) {
          return 0;
        }

        try {
          // Write to a temp file and rename so a crash mid-write can't
          // truncate the repo's config.
          const tempPath = `${configPath}.dyad-scrub-tmp`;
          await fs.writeFile(tempPath, scrubbed, "utf8");
          await fs.rename(tempPath, configPath);
          return 1;
        } catch (err) {
          logger.warn(`Failed to scrub credentials from ${configPath}:`, err);
          return 0;
        }
      }),
    );

    const totalScrubbed = counts.reduce<number>((sum, n) => sum + n, 0);
    if (totalScrubbed > 0) {
      logger.log(
        `Scrubbed embedded credentials from ${totalScrubbed} app git config(s)`,
      );
    }
  } catch (err) {
    logger.warn("Failed to scrub embedded credentials from git remotes:", err);
  }
}
