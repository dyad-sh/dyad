import {
  useQuery,
  useMutation,
  useQueryClient,
  useMutationState,
} from "@tanstack/react-query";
import { useAtom, useAtomValue } from "jotai";
import { useCallback, useEffect, useRef, useState } from "react";
import { edgeLogPollCursorsAtom } from "@/atoms/supabaseAtoms";
import { previewModeAtom, selectedAppIdAtom } from "@/atoms/appAtoms";
import { isPreviewOpenAtom } from "@/atoms/viewAtoms";
import {
  ipc,
  ConsoleEntry,
  SetSupabaseAppProjectParams,
  DeleteSupabaseOrganizationParams,
  SupabaseOrganizationInfo,
  SupabaseProject,
  SupabaseBranch,
  SupabaseRedeployProgress,
  CreateSupabaseProjectParams,
  SUPABASE_PROJECT_CREATED_BUT_UNLINKED,
} from "@/ipc/types";
import { useSettings } from "./useSettings";
import {
  hasSupabaseCredentialsForOrganization,
  isSupabaseConnected,
} from "@/lib/schemas";
import { queryKeys } from "@/lib/queryKeys";
import { useAppRunRemoteManager } from "@/app_run/AppRunRemoteProvider";
import { DEFAULT_AUTO_FETCH_SUPABASE_EDGE_FUNCTION_LOGS } from "@/shared/settings_defaults";
import {
  EDGE_LOGS_AUTH_FAILURE_POLL_INTERVAL_MS,
  EDGE_LOGS_POLL_INTERVAL_MS,
} from "@/shared/supabase_edge_logs";
import {
  applyEdgeLogPollResult,
  edgeLogPollKey,
  getEdgeLogPollStart,
  storeEdgeLogPollCursor,
} from "@/lib/supabase_edge_log_poll";

/**
 * Did a create fail *after* the project was created? Matched on the code the
 * handler sets, which survives IPC. Not on the kind: `Internal` is the
 * catch-all for bugs, so anything else raised on this path would otherwise
 * tell the user a project was minted when none was.
 */
export function isCreatedButUnlinkedError(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code ===
    SUPABASE_PROJECT_CREATED_BUT_UNLINKED
  );
}

export interface UseSupabaseOptions {
  branchesProjectId?: string | null;
  branchesOrganizationSlug?: string | null;
  edgeLogsProjectId?: string | null;
  edgeLogsOrganizationSlug?: string | null;
  edgeLogsAppId?: number | null; // The app id that `edgeLogsProjectId` belongs to
  /** The project is a self-hosted instance, read over SSH with no account. */
  edgeLogsSelfHosted?: boolean;
}

export function useSupabase(options: UseSupabaseOptions = {}) {
  const {
    branchesProjectId,
    branchesOrganizationSlug,
    edgeLogsProjectId,
    edgeLogsOrganizationSlug,
    edgeLogsAppId,
    edgeLogsSelfHosted = false,
  } = options;
  const queryClient = useQueryClient();
  const { settings } = useSettings();
  const isConnected = isSupabaseConnected(settings);

  const appRunManager = useAppRunRemoteManager();
  const selectedAppId = useAtomValue(selectedAppIdAtom);
  const isPreviewOpen = useAtomValue(isPreviewOpenAtom);
  const previewMode = useAtomValue(previewModeAtom);
  const [edgeLogPollCursors, setEdgeLogPollCursors] = useAtom(
    edgeLogPollCursorsAtom,
  );

  // Query: Load all connected Supabase organizations
  // Only runs when Supabase is connected to avoid unnecessary API calls
  const organizationsQuery = useQuery<SupabaseOrganizationInfo[], Error>({
    queryKey: queryKeys.supabase.organizations,
    queryFn: async () => {
      return ipc.supabase.listOrganizations();
    },
    enabled: isConnected,
    meta: { showErrorToast: true },
  });

  // Query: Load Supabase projects from all connected organizations
  // Only runs when there are connected organizations to avoid unauthorized errors
  const projectsQuery = useQuery<SupabaseProject[], Error>({
    queryKey: queryKeys.supabase.projects,
    queryFn: async () => {
      return ipc.supabase.listAllProjects();
    },
    enabled: (organizationsQuery.data?.length ?? 0) > 0,
    meta: { showErrorToast: true },
  });

  // Mutation: Delete a Supabase organization connection
  const deleteOrganizationMutation = useMutation<
    void,
    Error,
    DeleteSupabaseOrganizationParams
  >({
    mutationFn: async (params) => {
      await ipc.supabase.deleteOrganization(params);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.settings.user }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.supabase.organizations,
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.supabase.projects,
        }),
      ]);
    },
    meta: { showErrorToast: true },
  });

  // Tracked per app rather than read off the mutation: a single observer only
  // reports its most recent call, so with creates running for two apps the
  // second one's variables would describe the first app's pending state.
  // Counted rather than a membership set, so two creates for one app do not
  // unlock the form as soon as the first settles.
  const [creatingProjectAppIds, setCreatingProjectAppIds] = useState<
    ReadonlyMap<number, number>
  >(new Map());

  // Mutation: Create a Supabase project and link it to an app.
  // The handler does both, so a success here means the app is already
  // connected; callers only need to refresh.
  const createProjectMutation = useMutation<
    SupabaseProject,
    Error,
    CreateSupabaseProjectParams
  >({
    mutationFn: async (params) => {
      return ipc.supabase.createProject(params);
    },
    onMutate: ({ appId }) => {
      setCreatingProjectAppIds((current) =>
        new Map(current).set(appId, (current.get(appId) ?? 0) + 1),
      );
    },
    onSettled: (_project, _error, { appId }) => {
      setCreatingProjectAppIds((current) => {
        const remaining = (current.get(appId) ?? 0) - 1;
        const next = new Map(current);
        if (remaining > 0) next.set(appId, remaining);
        else next.delete(appId);
        return next;
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.supabase.projects });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.all });
    },
    // Only for the created-but-unlinked case, whose error tells the user to
    // pick the project from a list that is still the pre-create snapshot.
    // Refetching after an ordinary failure would be worse than nothing:
    // `listAllProjects` returns a partial list as a success, so an offline
    // create would also replace a good cached list with an empty one.
    onError: (error) => {
      if (!isCreatedButUnlinkedError(error)) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.supabase.projects });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.all });
    },
    // The connector renders the failure inline next to the form, and a toast on
    // top of that would say the same thing twice.
    meta: { showErrorToast: false },
  });

  // Mutation: Associate a Supabase project with an app
  const setAppProjectMutation = useMutation<
    void,
    Error,
    SetSupabaseAppProjectParams
  >({
    mutationFn: async (params) => {
      await ipc.supabase.setAppProject(params);
    },
    meta: { showErrorToast: true },
  });

  // Background link recovery needs mutation pending-state tracking without a
  // generic global error toast; the connector provides contextual feedback.
  const recoverAppProjectMutation = useMutation<
    void,
    Error,
    SetSupabaseAppProjectParams
  >({
    mutationFn: async (params) => {
      await ipc.supabase.setAppProject(params);
    },
  });

  // Mutation: Remove a Supabase project association from an app
  const unsetAppProjectMutation = useMutation<void, Error, number>({
    mutationFn: async (appId) => {
      await ipc.supabase.unsetAppProject({ app: appId });
    },
    meta: { showErrorToast: true },
  });

  // Query: Load branches for a Supabase project
  const branchesQuery = useQuery<SupabaseBranch[], Error>({
    queryKey: queryKeys.supabase.branches({
      projectId: branchesProjectId ?? "",
      organizationSlug: branchesOrganizationSlug ?? null,
    }),
    queryFn: async () => {
      const list = await ipc.supabase.listBranches({
        projectId: branchesProjectId!,
        organizationSlug: branchesOrganizationSlug ?? null,
      });
      return Array.isArray(list) ? list : [];
    },
    enabled: !!branchesProjectId,
  });

  // Query: Poll edge function logs for a Supabase project.
  // Only while the "Automatically fetch Supabase Edge Function logs" setting
  // is on (off by default, including while settings load): when it is off
  // nothing fetches on mount, on poll ticks, on focus or on reconnect. The
  // agent's read_logs tool fetches on demand in the main process either way.
  // Polling + in-flight serialization + background-tab pause are all handled
  // by React Query. Side effects live in the useEffect below, not in queryFn.
  const edgeLogPollCursorsRef = useRef(edgeLogPollCursors);
  edgeLogPollCursorsRef.current = edgeLogPollCursors;

  const autoFetchEdgeLogs =
    settings?.autoFetchSupabaseEdgeFunctionLogs ??
    DEFAULT_AUTO_FETCH_SUPABASE_EDGE_FUNCTION_LOGS;
  const edgeLogsActiveAppId =
    edgeLogsAppId !== null && edgeLogsAppId !== undefined
      ? edgeLogsAppId
      : null;
  // A project link can outlive its organization's credentials; polling it
  // would only fail on every tick.
  const edgeLogsEnabled =
    autoFetchEdgeLogs &&
    (edgeLogsSelfHosted ||
      hasSupabaseCredentialsForOrganization(
        settings,
        edgeLogsOrganizationSlug ?? null,
      )) &&
    isPreviewOpen &&
    previewMode === "preview" &&
    !!edgeLogsProjectId &&
    edgeLogsActiveAppId !== null &&
    edgeLogsActiveAppId === selectedAppId;
  const edgeLogsQuery = useQuery<
    {
      appId: number;
      pollKey: string;
      requestedAt: number;
      entries: ConsoleEntry[];
      retryFrom?: number;
      warning?: string;
      authFailed?: boolean;
    },
    Error
  >({
    queryKey: edgeLogsEnabled
      ? queryKeys.supabase.edgeLogs({
          projectId: edgeLogsProjectId!,
          appId: edgeLogsActiveAppId,
          organizationSlug: edgeLogsOrganizationSlug ?? null,
        })
      : ["supabase", "edgeLogs", "disabled"],
    queryFn: async () => {
      const projectId = edgeLogsProjectId!;
      const appId = edgeLogsActiveAppId;
      if (appId === null) {
        throw new Error("Cannot fetch Supabase edge logs without an app id");
      }
      const organizationSlug = edgeLogsOrganizationSlug ?? null;
      const pollKey = edgeLogPollKey({ appId, projectId, organizationSlug });
      const requestedAt = Date.now();
      const result = await ipc.supabase.getEdgeLogs({
        projectId,
        timestampStart: getEdgeLogPollStart(
          edgeLogPollCursorsRef.current[pollKey],
          requestedAt,
        ),
        appId,
        organizationSlug,
      });
      return { appId, pollKey, requestedAt, ...result };
    },
    enabled: edgeLogsEnabled,
    // Rejected credentials stay rejected until the user reconnects, so poll
    // slowly until a poll succeeds again.
    refetchInterval: (query) =>
      query.state.data?.authFailed
        ? EDGE_LOGS_AUTH_FAILURE_POLL_INTERVAL_MS
        : EDGE_LOGS_POLL_INTERVAL_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // Apply side effects once per successful fetch. dataUpdatedAt changes on
  // every successful response (even when the returned array is empty), so
  // this fires exactly once per poll tick.
  const edgeLogsDataUpdatedAt = edgeLogsQuery.dataUpdatedAt;
  useEffect(() => {
    if (!edgeLogsEnabled || !edgeLogsDataUpdatedAt) return;
    const edgeLogsResult = edgeLogsQuery.data;
    if (!edgeLogsResult) return;
    const { appId, pollKey, requestedAt, entries, retryFrom } = edgeLogsResult;

    // Polls overlap so late-arriving logs are seen, and React Query serves
    // cached data again on remount (StrictMode double-invokes, too). The
    // cursor delivers each provider log id to the preview console once.
    // Fetched logs stay in the main-process cache that read_logs reads, so
    // they are not forwarded to the central log store as well.
    const { newEntries, cursor } = applyEdgeLogPollResult(
      edgeLogPollCursorsRef.current[pollKey],
      entries,
      requestedAt,
      retryFrom,
    );
    edgeLogPollCursorsRef.current = storeEdgeLogPollCursor(
      edgeLogPollCursorsRef.current,
      pollKey,
      cursor,
      requestedAt,
    );
    setEdgeLogPollCursors((prev) =>
      storeEdgeLogPollCursor(prev, pollKey, cursor, requestedAt),
    );
    if (newEntries.length > 0) {
      appRunManager.previewConsole.append(appId, newEntries);
    }
    // edgeLogsDataUpdatedAt is the stable per-fetch trigger; other deps are
    // read via ref or are stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edgeLogsDataUpdatedAt]);

  return {
    // Data
    organizations: organizationsQuery.data ?? [],
    projects: projectsQuery.data ?? [],
    branches: branchesQuery.data ?? [],

    // Organizations query state
    isLoadingOrganizations: organizationsQuery.isLoading,
    isFetchingOrganizations: organizationsQuery.isFetching,
    organizationsError: organizationsQuery.error,

    // Projects query state
    isLoadingProjects: projectsQuery.isLoading,
    isFetchingProjects: projectsQuery.isFetching,
    projectsError: projectsQuery.error,

    // Branches query state
    isLoadingBranches: branchesQuery.isLoading,
    isFetchingBranches: branchesQuery.isFetching,
    branchesError: branchesQuery.error,

    // Mutation states
    isCreatingProjectForApp: (appId: number) =>
      (creatingProjectAppIds.get(appId) ?? 0) > 0,
    isDeletingOrganization: deleteOrganizationMutation.isPending,
    isSettingAppProject:
      setAppProjectMutation.isPending || recoverAppProjectMutation.isPending,
    isUnsettingAppProject: unsetAppProjectMutation.isPending,
    isLoadingEdgeLogs: edgeLogsQuery.isFetching,
    edgeLogsWarning: edgeLogsEnabled
      ? (edgeLogsQuery.error?.message ?? edgeLogsQuery.data?.warning ?? null)
      : null,

    // Actions
    refetchOrganizations: organizationsQuery.refetch,
    refetchProjects: projectsQuery.refetch,
    refetchBranches: branchesQuery.refetch,
    deleteOrganization: deleteOrganizationMutation.mutateAsync,
    createProject: createProjectMutation.mutateAsync,
    setAppProject: setAppProjectMutation.mutateAsync,
    recoverAppProject: recoverAppProjectMutation.mutateAsync,
    unsetAppProject: unsetAppProjectMutation.mutateAsync,
  };
}

export function useRedeploySupabaseFunctions(appId: number) {
  const [progress, setProgress] = useState<SupabaseRedeployProgress | null>(
    null,
  );
  const mutationKey = queryKeys.supabase.redeploy({ appId });
  const activeOperationIds = useMutationState<string | null>({
    filters: { mutationKey, status: "pending" },
    select: (pendingMutation) => {
      const variables = pendingMutation.state.variables as
        | { appId: number; operationId: string }
        | undefined;
      return variables?.operationId ?? null;
    },
  });
  const cachedOperationId = activeOperationIds.at(-1) ?? null;
  const activeOperationIdRef = useRef<string | null>(cachedOperationId);

  useEffect(() => {
    activeOperationIdRef.current = cachedOperationId;
  }, [cachedOperationId]);

  useEffect(() => {
    return ipc.events.supabase.onRedeployProgress((nextProgress) => {
      if (nextProgress.operationId === activeOperationIdRef.current) {
        setProgress(nextProgress);
      }
    });
  }, []);

  const mutation = useMutation({
    mutationKey,
    mutationFn: (params: { appId: number; operationId: string }) =>
      ipc.supabase.redeployAllFunctions(params),
  });

  const redeployAllFunctions = useCallback(async () => {
    const operationId = `supabase-redeploy:${globalThis.crypto.randomUUID()}`;
    activeOperationIdRef.current = operationId;
    setProgress(null);
    try {
      return await mutation.mutateAsync({ appId, operationId });
    } finally {
      activeOperationIdRef.current = null;
    }
  }, [appId, mutation]);

  return {
    redeployAllFunctions,
    redeployProgress: progress,
    isRedeployingFunctions: activeOperationIds.length > 0,
  };
}
