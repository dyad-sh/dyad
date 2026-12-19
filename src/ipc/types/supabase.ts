import { z } from "zod";
import type { CreateProjectRequestBody } from "@dyad-sh/supabase-management-js";
import {
  defineContract,
  defineEvent,
  createClient,
  createEventClient,
} from "../contracts/core";

// =============================================================================
// Supabase Schemas
// =============================================================================

export const SupabaseOrganizationInfoSchema = z.object({
  organizationSlug: z.string(),
  name: z.string().optional(),
  ownerEmail: z.string().optional(),
});

export type SupabaseOrganizationInfo = z.infer<
  typeof SupabaseOrganizationInfoSchema
>;

export const SupabaseProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  region: z.string(),
  organizationSlug: z.string(),
});

export type SupabaseProject = z.infer<typeof SupabaseProjectSchema>;

export const SupabaseBranchSchema = z.object({
  id: z.string(),
  name: z.string(),
  isDefault: z.boolean(),
  projectRef: z.string(),
  parentProjectRef: z.string().nullable(),
});

export type SupabaseBranch = z.infer<typeof SupabaseBranchSchema>;

export const DeleteSupabaseOrganizationParamsSchema = z.object({
  organizationSlug: z.string(),
});

export type DeleteSupabaseOrganizationParams = z.infer<
  typeof DeleteSupabaseOrganizationParamsSchema
>;

export const ListSupabaseBranchesParamsSchema = z.object({
  projectId: z.string(),
  organizationSlug: z.string().nullable().optional(),
});

export const GetSupabaseEdgeLogsParamsSchema = z.object({
  projectId: z.string(),
  timestampStart: z.number().optional(),
  appId: z.number(),
  organizationSlug: z.string().nullable(),
});

export const ConsoleEntrySchema = z.object({
  level: z.enum(["info", "warn", "error"]),
  type: z.enum(["server", "client", "edge-function", "network-requests"]),
  message: z.string(),
  timestamp: z.number(),
  sourceName: z.string().optional(),
  appId: z.number(),
  runtimeBoundary: z.enum(["start", "restart", "rebuild"]).optional(),
  /**
   * The provider's id for a log fetched from a remote service (Supabase Edge
   * Function logs). Distinct events can share a timestamp and message, so
   * consumers deduplicate repeated fetches by this id.
   */
  providerLogId: z.string().optional(),
});

export type ConsoleEntry = z.infer<typeof ConsoleEntrySchema>;

export const SetSupabaseAppProjectParamsSchema = z.object({
  appId: z.number(),
  projectId: z.string().nullable().optional(),
  parentProjectId: z.string().nullable().optional(),
  organizationSlug: z.string().nullable().optional(),
});

export type SetSupabaseAppProjectParams = z.infer<
  typeof SetSupabaseAppProjectParamsSchema
>;

export const SupabaseRedeployProgressSchema = z.object({
  appId: z.number().int().positive(),
  operationId: z.string().min(1).max(256),
  phase: z.enum(["deploying", "finished", "failed"]),
  total: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  functionName: z.string().optional(),
});

export type SupabaseRedeployProgress = z.infer<
  typeof SupabaseRedeployProgressSchema
>;

/**
 * Regions offered in the create-project picker. Hard-coded because the
 * Management API has no endpoint that lists them. Supabase stays the authority
 * on what is actually valid — see `SupabaseRegionSchema` — so a stale list only
 * means a newly added region is missing from the dropdown.
 */
export const SUPABASE_REGIONS = [
  { id: "us-east-1", label: "East US (North Virginia)" },
  { id: "us-east-2", label: "East US (Ohio)" },
  { id: "us-west-1", label: "West US (North California)" },
  { id: "us-west-2", label: "West US (Oregon)" },
  { id: "ca-central-1", label: "Canada (Central)" },
  { id: "sa-east-1", label: "South America (Sao Paulo)" },
  { id: "eu-west-1", label: "West EU (Ireland)" },
  { id: "eu-west-2", label: "West EU (London)" },
  { id: "eu-west-3", label: "West EU (Paris)" },
  { id: "eu-central-1", label: "Central EU (Frankfurt)" },
  { id: "eu-central-2", label: "Central EU (Zurich)" },
  { id: "eu-north-1", label: "North EU (Stockholm)" },
  { id: "ap-south-1", label: "South Asia (Mumbai)" },
  { id: "ap-southeast-1", label: "Southeast Asia (Singapore)" },
  { id: "ap-northeast-1", label: "Northeast Asia (Tokyo)" },
  { id: "ap-northeast-2", label: "Northeast Asia (Seoul)" },
  { id: "ap-southeast-2", label: "Oceania (Sydney)" },
  { id: "ap-east-1", label: "East Asia (Hong Kong)" },
] as const;

export const DEFAULT_SUPABASE_REGION = "us-east-1";

export const SUPABASE_PROJECT_NAME_MAX_LENGTH = 64;

export type SupabaseRegionId = (typeof SUPABASE_REGIONS)[number]["id"];

// Type-only, so nothing from the SDK reaches the renderer bundle. Fails the
// typecheck naming the offender if the list above and the region enum in the
// Management API spec ever diverge, in either direction.
//
// If a `@dyad-sh/supabase-management-js` bump fails the typecheck here, that is
// this guard doing its job: Supabase added or renamed a region, and
// `SUPABASE_REGIONS` above needs the same edit.
type AssertNever<T extends never> = T;
type _EveryApiRegionIsOffered = AssertNever<
  Exclude<CreateProjectRequestBody["region"], SupabaseRegionId>
>;
type _NoRegionOfferedThatTheApiRejects = AssertNever<
  Exclude<SupabaseRegionId, CreateProjectRequestBody["region"]>
>;

/**
 * Deliberately not an enum over `SUPABASE_REGIONS`: that would make the local
 * list a second gate, so a region Supabase added would be rejected here before
 * it could ever be sent. Supabase rejects a bad region with an explanation the
 * create path already surfaces.
 */
export const SupabaseRegionSchema = z.string().min(1);

export const CreateSupabaseProjectParamsSchema = z.object({
  appId: z.number(),
  // Trimmed here too, not just in the form: a non-UI caller sending "   " would
  // otherwise pass validation and reach Supabase as an empty name.
  name: z.string().trim().min(1).max(SUPABASE_PROJECT_NAME_MAX_LENGTH),
  organizationSlug: z.string().min(1),
  region: SupabaseRegionSchema,
});

export type CreateSupabaseProjectParams = z.infer<
  typeof CreateSupabaseProjectParamsSchema
>;

/**
 * Set as the `code` on the create failure that leaves a real project behind,
 * unlinked. `code` survives IPC, so the renderer can tell that one failure
 * apart from every other way a create can fail.
 */
export const SUPABASE_PROJECT_CREATED_BUT_UNLINKED =
  "supabase_project_created_but_unlinked";

// =============================================================================
// Supabase Contracts
// =============================================================================

/** SSH details shown to the renderer; the private key never leaves main. */
export const SupabaseSelfHostedSshSummarySchema = z.object({
  host: z.string(),
  port: z.number(),
  username: z.string(),
});

export const SupabaseSelfHostedInstanceSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  studioUrl: z.string().nullable(),
  /** Null when added without SSH; edge functions are then not deployed. */
  ssh: SupabaseSelfHostedSshSummarySchema.nullable(),
});

export type SupabaseSelfHostedInstance = z.infer<
  typeof SupabaseSelfHostedInstanceSchema
>;

export const AddSupabaseSelfHostedInstanceParamsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  url: z.string().trim().min(1).max(2048),
  studioUrl: z.string().trim().max(2048).nullable(),
  anonKey: z.string().trim().min(1).max(4096),
  serviceKey: z.string().trim().min(1).max(4096),
  /** SSH access for deploying edge functions, or null to skip them. */
  ssh: z
    .object({
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65535),
      username: z.string().trim().min(1).max(64),
      /** A key the user pasted, or the Coolify key an import chose. */
      privateKey: z.string().trim().min(1).max(16384).optional(),
      coolifyKeyUuid: z.string().trim().min(1).max(200).optional(),
    })
    .refine(
      (ssh) =>
        (ssh.privateKey === undefined) !== (ssh.coolifyKeyUuid === undefined),
      { message: "Give either a private key or a Coolify key, not both." },
    )
    .nullable(),
});

export type AddSupabaseSelfHostedInstanceParams = z.infer<
  typeof AddSupabaseSelfHostedInstanceParamsSchema
>;

export const supabaseContracts = {
  listOrganizations: defineContract({
    channel: "supabase:list-organizations",
    input: z.void(),
    output: z.array(SupabaseOrganizationInfoSchema),
  }),

  deleteOrganization: defineContract({
    channel: "supabase:delete-organization",
    input: DeleteSupabaseOrganizationParamsSchema,
    output: z.void(),
  }),

  listAllProjects: defineContract({
    channel: "supabase:list-all-projects",
    input: z.void(),
    output: z.array(SupabaseProjectSchema),
  }),

  /**
   * Creating and linking are one contract on purpose: a project created but not
   * linked would be an orphan the user has to clean up in the dashboard, which
   * is the trip this feature exists to avoid.
   */
  createProject: defineContract({
    channel: "supabase:create-project",
    input: CreateSupabaseProjectParamsSchema,
    output: SupabaseProjectSchema,
    // The mutation's onSuccess refreshes only the window that fired it, and the
    // same app can be open in another. `apps` as well as `app` because the list
    // decides which provider connector a window renders.
    invalidates: (input) => [
      { family: "apps" },
      { family: "app", appId: input.appId },
      // The project list itself gained an entry, so a peer window with the
      // selector open would otherwise not offer the new project.
      { family: "provider-status", provider: "supabase" },
    ],
    // The acting window already refreshes these in the mutation's onSuccess.
    // Without this it would refetch the project list a second time, cancelling
    // the one in flight, and invalidate settings for good measure.
    originHandles: (input) => [
      { family: "apps" },
      { family: "app", appId: input.appId },
      { family: "provider-status", provider: "supabase" },
    ],
  }),

  listBranches: defineContract({
    channel: "supabase:list-branches",
    input: ListSupabaseBranchesParamsSchema,
    output: z.array(SupabaseBranchSchema),
  }),

  getEdgeLogs: defineContract({
    channel: "supabase:get-edge-logs",
    input: GetSupabaseEdgeLogsParamsSchema,
    output: z.object({
      entries: z.array(ConsoleEntrySchema),
      /** Earliest incomplete time to retain in the next bounded poll window. */
      retryFrom: z.number().optional(),
      warning: z.string().optional(),
      /**
       * Supabase rejected Dyad's credentials. Retrying every poll will not
       * fix that, so the renderer polls less often until a poll succeeds.
       */
      authFailed: z.boolean().optional(),
    }),
  }),

  // Same scopes as the Neon equivalents: these repoint an app's provider too,
  // and a peer window that misses it keeps offering the other provider for an
  // app that now has one. No `provider-status` here — repointing an app does
  // not change the project list.
  setAppProject: defineContract({
    channel: "supabase:set-app-project",
    input: SetSupabaseAppProjectParamsSchema,
    output: z.void(),
    invalidates: (input) => [
      { family: "apps" },
      { family: "app", appId: input.appId },
    ],
  }),

  unsetAppProject: defineContract({
    channel: "supabase:unset-app-project",
    input: z.object({ app: z.number() }),
    output: z.void(),
    invalidates: (input) => [
      { family: "apps" },
      { family: "app", appId: input.app },
    ],
  }),

  /**
   * Whether the app's generated Supabase client still authenticates with the
   * project's legacy `anon` key AND a publishable key exists to replace it.
   * False when there's nothing to offer, including when the app isn't
   * connected to Supabase — checking is never an error.
   */
  detectLegacyAppKey: defineContract({
    channel: "supabase:detect-legacy-app-key",
    input: z.object({ appId: z.number() }),
    output: z.object({ hasLegacyKey: z.boolean() }),
  }),

  /**
   * Rewrite the app's generated Supabase client to use the project's
   * publishable key instead of the legacy `anon` key it was generated with.
   *
   * `outcome` distinguishes a successful switch from an app that was already
   * migrated and from one the switch can't act on at all, so the UI never tells
   * a user their key is current when it is still legacy.
   *
   * Declares `invalidates` because the handler rewrites a file and may commit
   * it: the mutation's own `onSuccess` refreshes only the window that fired it,
   * and Dyad can have the same app open in another.
   */
  switchAppToPublishableKey: defineContract({
    channel: "supabase:switch-app-to-publishable-key",
    input: z.object({ appId: z.number() }),
    output: z.object({
      outcome: z.enum(["switched", "already-current", "not-applicable"]),
    }),
    invalidates: (input) => [
      { family: "versions", appId: input.appId },
      { family: "uncommitted-files", appId: input.appId },
    ],
  }),

  redeployAllFunctions: defineContract({
    channel: "supabase:redeploy-all-functions",
    input: z.object({
      appId: z.number().int().positive(),
      operationId: z.string().min(1).max(256),
    }),
    output: z.object({
      functionCount: z.number().int().nonnegative(),
      prunedFunctionNames: z.array(z.string()),
      errors: z.array(z.string()),
    }),
  }),

  listSelfHostedInstances: defineContract({
    channel: "supabase:list-self-hosted-instances",
    input: z.void(),
    output: z.array(
      SupabaseSelfHostedInstanceSchema.extend({
        linkedApps: z.array(z.object({ id: z.number(), name: z.string() })),
      }),
    ),
  }),

  /**
   * Runs the connect-time checks before saving, so an instance Dyad cannot use
   * is never stored.
   */
  addSelfHostedInstance: defineContract({
    channel: "supabase:add-self-hosted-instance",
    input: AddSupabaseSelfHostedInstanceParamsSchema,
    output: z.object({ instance: SupabaseSelfHostedInstanceSchema }),
    invalidates: () => [{ family: "provider-status", provider: "supabase" }],
  }),

  /** Supabase services on the connected Coolify instance, for importing one. */
  listCoolifySupabaseServices: defineContract({
    channel: "supabase:list-coolify-supabase-services",
    input: z.void(),
    output: z.array(
      z.object({
        uuid: z.string(),
        name: z.string(),
        url: z.string().nullable(),
      }),
    ),
  }),

  /**
   * Reads a Coolify Supabase service's URL, keys and server, to fill in the
   * add form. Nothing is saved until the user adds the instance.
   */
  importCoolifySupabaseService: defineContract({
    channel: "supabase:import-coolify-supabase-service",
    input: z.object({ serviceUuid: z.string().min(1) }),
    output: z.object({
      name: z.string(),
      url: z.string(),
      anonKey: z.string(),
      serviceKey: z.string(),
      studioUrl: z.string(),
      ssh: z
        .object({
          host: z.string(),
          port: z.number().int(),
          username: z.string(),
          coolifyKeyUuid: z.string().nullable(),
        })
        .nullable(),
    }),
  }),

  /** What Dyad can tell about a self-hosted instance's email, read fresh. */
  getSelfHostedEmailStatus: defineContract({
    channel: "supabase:get-self-hosted-email-status",
    input: z.object({ projectId: z.string().min(1) }),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("autoconfirm") }),
      z.object({ kind: z.literal("not-configured") }),
      z.object({
        kind: z.literal("configured"),
        host: z.string(),
        brokenLinkOrigin: z.string().nullable(),
      }),
      z.object({ kind: z.literal("unknown") }),
    ]),
  }),

  /**
   * Edge functions on a self-hosted instance whose update may not be serving
   * yet, because a worker started before the deploy can still be running.
   */
  listPendingSelfHostedFunctionUpdates: defineContract({
    channel: "supabase:list-pending-self-hosted-function-updates",
    input: z.object({ projectId: z.string().min(1) }),
    output: z.array(
      z.object({ functionName: z.string(), liveByMs: z.number() }),
    ),
  }),

  /** Disconnects every app linked to the instance, then removes it. */
  removeSelfHostedInstance: defineContract({
    channel: "supabase:remove-self-hosted-instance",
    input: z.object({ id: z.string().min(1) }),
    output: z.void(),
    invalidates: () => [
      { family: "provider-status", provider: "supabase" },
      { family: "apps" },
    ],
  }),

  // Test-only channel
  fakeConnectAndSetProject: defineContract({
    channel: "supabase:fake-connect-and-set-project",
    input: z.object({
      // Omitted by surfaces with no app (Settings), which only reconnect.
      appId: z.number().optional(),
      fakeProjectId: z.string(),
    }),
    output: z.void(),
  }),
} as const;

export const supabaseEvents = {
  redeployProgress: defineEvent({
    channel: "supabase:redeploy-progress",
    payload: SupabaseRedeployProgressSchema,
  }),
} as const;

// =============================================================================
// Supabase Client
// =============================================================================

export const supabaseClient = createClient(supabaseContracts);
export const supabaseEventClient = createEventClient(supabaseEvents);
