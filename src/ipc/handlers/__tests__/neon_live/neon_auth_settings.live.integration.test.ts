// Live checks of the Neon Auth settings Dyad changes for an app: the email
// verification switch, and the domains a deployed app signs users in from.
// Both go straight to Neon's API, and Dyad reads back what Neon stores, so a
// change in Neon's config format or domain format breaks them silently.
//
// Skipped unless DYAD_LIVE_NEON_API_KEY is set. Each test creates its own Neon
// project and deletes it afterwards.
//
//   DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon
import { randomUUID } from "node:crypto";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("@/neon_admin/neon_management_client", async (importOriginal) => {
  const { withLiveNeonClient } = await import("@/testing/neon_live_client");
  return withLiveNeonClient(await importOriginal());
});

import { ipc } from "@/ipc/types";
import { NeonAuthEmailAndPasswordConfigSchema } from "@/ipc/types/neon";
import {
  ensureNeonAuth,
  ensureNeonAuthTrustedDomain,
} from "@/ipc/utils/neon_utils";
import {
  canonicalOrigin,
  reconcileTrustedDomains,
} from "@/ipc/utils/vercel_neon_sync_helpers";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";
import {
  LIVE_NEON_API_KEY,
  liveNeon,
  useNodeNetworking,
} from "@/testing/neon_live_client";
import {
  LIVE_CLEANUP_TIMEOUT_MS,
  LIVE_TEST_TIMEOUT_MS,
  authOnBranch,
  authRequest,
  deleteStaleLiveProjects,
  liveNeonApps,
  liveNeonProjects,
  liveProjectName,
} from "@/testing/neon_live_harness";

useNodeNetworking();

describe.skipIf(!LIVE_NEON_API_KEY)(
  "Neon Auth settings (live Neon API)",
  () => {
    let harness: HybridChatHarness;
    let liveApps: ReturnType<typeof liveNeonApps>;
    const projects = liveNeonProjects();

    beforeAll(async () => {
      harness = await setupHybridChatHarness({
        electronMock: h,
        settings: { isTestMode: true },
      });
      liveApps = liveNeonApps(harness);
      await deleteStaleLiveProjects();
    }, 120_000);

    afterEach(() => projects.deleteAll(), LIVE_CLEANUP_TIMEOUT_MS);

    afterAll(async () => {
      await harness?.dispose();
    });

    it(
      "turns email verification on and off for the app's branch, and Neon Auth enforces it",
      async () => {
        const { appId } = await liveApps.create("neon-verification");
        const created = await ipc.neon.createProject({
          name: liveProjectName("verification"),
          appId,
        });
        projects.track(created.id);
        const projectId = created.id;
        const developmentBranchId = (await liveApps.row(appId))
          .neonDevelopmentBranchId!;
        // Dyad reads the config through a cache the live client can't reach, so
        // read it from Neon, in the shape Dyad parses it into.
        const storedConfig = async () =>
          NeonAuthEmailAndPasswordConfigSchema.parse(
            (
              await liveNeon.getNeonAuthEmailAndPasswordConfig(
                projectId,
                developmentBranchId,
              )
            ).data,
          );
        expect((await storedConfig()).enabled).toBe(true);

        const on = await ipc.neon.updateEmailVerification({
          appId,
          requireEmailVerification: true,
        });
        expect(NeonAuthEmailAndPasswordConfigSchema.parse(on)).toMatchObject({
          require_email_verification: true,
          send_verification_email_on_sign_up: true,
        });
        expect(await storedConfig()).toMatchObject({
          require_email_verification: true,
          send_verification_email_on_sign_up: true,
        });
        // A new user can sign up but not sign in before verifying.
        const unverified = `unverified-${randomUUID()}@example.com`;
        expect(
          await authOnBranch(
            projectId,
            developmentBranchId,
            "sign-up",
            unverified,
          ),
        ).toBe(200);
        expect(
          await authOnBranch(
            projectId,
            developmentBranchId,
            "sign-in",
            unverified,
          ),
          "an unverified user signed in",
        ).not.toBe(200);

        const off = await ipc.neon.updateEmailVerification({
          appId,
          requireEmailVerification: false,
        });
        expect(NeonAuthEmailAndPasswordConfigSchema.parse(off)).toMatchObject({
          require_email_verification: false,
          send_verification_email_on_sign_up: false,
        });
        expect(await storedConfig()).toMatchObject({
          require_email_verification: false,
          send_verification_email_on_sign_up: false,
        });
        const noVerification = `open-${randomUUID()}@example.com`;
        expect(
          await authOnBranch(
            projectId,
            developmentBranchId,
            "sign-up",
            noVerification,
          ),
        ).toBe(200);
        expect(
          await authOnBranch(
            projectId,
            developmentBranchId,
            "sign-in",
            noVerification,
          ),
        ).toBe(200);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it(
      "trusts a deployed app's domain once however it is written, and Neon Auth accepts sign-ins only from trusted domains",
      async () => {
        const { projectId, mainBranch } =
          await projects.create("trusted-domain");
        const baseUrl = (await ensureNeonAuth({
          projectId,
          branchId: mainBranch.id,
        }))!;
        expect(baseUrl).toBeTruthy();
        const host = `dyad-live-${randomUUID().slice(0, 8)}.vercel.app`;
        const origin = `https://${host}`;
        const ensure = (value: string) =>
          ensureNeonAuthTrustedDomain({
            projectId,
            branchId: mainBranch.id,
            origin: value,
          });
        const storedDomains = async () =>
          (
            await liveNeon.listBranchNeonAuthTrustedDomains(
              projectId,
              mainBranch.id,
            )
          ).data.domains.map((d) => d.domain);

        expect(await ensure(origin)).toBe(origin);
        // However Neon stores it, Dyad recognizes it as already trusted.
        expect(
          reconcileTrustedDomains(await storedDomains(), [origin]),
        ).toEqual([]);
        for (const variant of [
          `${origin}/`,
          `HTTPS://${host.toUpperCase()}/some/path?x=1`,
          host,
        ]) {
          expect(await ensure(variant), variant).toBeNull();
        }
        expect(
          (await storedDomains()).filter((d) => canonicalOrigin(d) === origin),
        ).toHaveLength(1);

        // Two windows registering the same new domain at once both succeed.
        const second = `https://dyad-live-${randomUUID().slice(0, 8)}.vercel.app`;
        const results = await Promise.all([ensure(second), ensure(second)]);
        expect(results).toContain(second);
        // Neon refuses the second add (a 400), so the domain is stored once.
        expect(
          (await storedDomains()).filter((d) => canonicalOrigin(d) === second),
        ).toHaveLength(1);

        const email = `deployed-${randomUUID()}@example.com`;
        expect(
          (await authRequest({ baseUrl, route: "sign-up", email, origin }))
            .status,
        ).toBe(200);
        expect(
          (await authRequest({ baseUrl, route: "sign-in", email, origin }))
            .status,
        ).toBe(200);
        expect(
          (
            await authRequest({
              baseUrl,
              route: "sign-in",
              email,
              origin: `https://untrusted-${randomUUID().slice(0, 8)}.vercel.app`,
            })
          ).status,
        ).toBe(403);
      },
      LIVE_TEST_TIMEOUT_MS,
    );
  },
);
