import { describe, expect, it } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { queryKeysForInvalidationScope } from "./query_keys";

it("refreshes only spec lists and legacy detection for app-scoped and recovery invalidations", () => {
  // Legacy `tests/` detection reads spec files too: a merge that adds or
  // removes one must not leave the migration banner stale.
  expect(
    queryKeysForInvalidationScope({ family: "test-specs", appId: 7 }),
  ).toEqual([
    queryKeys.tests.list({ appId: 7 }),
    queryKeys.tests.legacy({ appId: 7 }),
  ]);
  // Recovery must reach every app's spec list and detection, not one app's.
  expect(queryKeysForInvalidationScope({ family: "test-specs" })).toEqual([
    queryKeys.tests.lists,
    queryKeys.tests.legacyAll,
  ]);
  const [listsPrefix, legacyPrefix] = queryKeysForInvalidationScope({
    family: "test-specs",
  });
  const hasPrefix = (key: readonly unknown[], prefix: readonly unknown[]) =>
    prefix.every((part, index) => key[index] === part);
  expect(hasPrefix(queryKeys.tests.list({ appId: 7 }), listsPrefix)).toBe(true);
  expect(hasPrefix(queryKeys.tests.legacy({ appId: 7 }), legacyPrefix)).toBe(
    true,
  );
  // Test runs and queues are not spec files.
  for (const key of [
    queryKeys.tests.queue({ appId: 7 }),
    queryKeys.tests.activeRun({ appId: 7 }),
    queryKeys.tests.recentRuns({ appId: 7 }),
  ]) {
    expect(hasPrefix(key, listsPrefix)).toBe(false);
    expect(hasPrefix(key, legacyPrefix)).toBe(false);
  }
});

describe("the app-name scope", () => {
  it("reaches both the check and folder-preview caches", () => {
    // Both the name-check and folder-preview hooks disable every React Query
    // refetch trigger and share no key prefix with {family:"apps"} or
    // {family:"app"}, so without this scope no lifecycle invalidation could
    // reach them. The scope maps to both roots so a single delete/rename
    // clears every name's cached verdict.
    expect(queryKeysForInvalidationScope({ family: "app-name" })).toEqual([
      queryKeys.appName.checkAll,
      queryKeys.appName.folderPreviewAll,
    ]);
  });

  it("refreshes the Neon migration status with the app", () => {
    // The banner caches the status; app changes such as a new deploy
    // database must not leave it stale.
    expect(
      queryKeysForInvalidationScope({ family: "app", appId: 7 }),
    ).toContainEqual(queryKeys.neon.developmentBranchStatus({ appId: 7 }));
  });

  it("is not reached by the apps or app scopes", () => {
    // The roots are intentionally distinct from the apps family: ["apps"] is
    // not a prefix of ["checkAppName", ...] or ["appFolderPreview", ...], so
    // an {family:"apps"} invalidation alone cannot clear a stale preview.
    const appsKeys = [
      ...queryKeysForInvalidationScope({ family: "apps" }),
      ...queryKeysForInvalidationScope({ family: "app", appId: 7 }),
    ];
    for (const key of appsKeys) {
      expect(key).not.toEqual(queryKeys.appName.checkAll);
      expect(key).not.toEqual(queryKeys.appName.folderPreviewAll);
    }
  });

  it("prefixes the per-name keys the hooks cache under", () => {
    // invalidateQueries/removeQueries are prefix matches: invalidating the
    // root must cover every per-name/per-appId entry the hooks create.
    const checkEntry = queryKeys.appName.check({ name: "my-app" });
    const folderEntry = queryKeys.appName.folderPreview({
      name: "my-app",
      appId: 7,
    });
    expect(checkEntry.slice(0, queryKeys.appName.checkAll.length)).toEqual(
      queryKeys.appName.checkAll,
    );
    expect(
      folderEntry.slice(0, queryKeys.appName.folderPreviewAll.length),
    ).toEqual(queryKeys.appName.folderPreviewAll);
  });
});

describe("the coolify scope", () => {
  it("reaches the status query, which apps and app do not", () => {
    // A contract can declare an invalidation for a scope this function does
    // not map, and nothing complains: the event fires, resolves to no keys,
    // and the panel in the other window stays exactly as stale as before.
    // That is what the coolify contracts did until this scope existed.
    expect(
      queryKeysForInvalidationScope({ family: "coolify", appId: 7 }),
    ).toEqual([queryKeys.coolify.status({ appId: 7 })]);

    expect(queryKeysForInvalidationScope({ family: "coolify" })).toEqual([
      queryKeys.coolify.all,
    ]);

    // The other scopes those contracts declare reach the list and the detail,
    // neither of which is where the connection is read from.
    const others = [
      ...queryKeysForInvalidationScope({ family: "apps" }),
      ...queryKeysForInvalidationScope({ family: "app", appId: 7 }),
    ];
    expect(others).not.toContainEqual(queryKeys.coolify.status({ appId: 7 }));
  });
});
