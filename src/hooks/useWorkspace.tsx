import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useAuth } from "@/hooks/use-auth";
import { withRequestDeadline } from "@/lib/request-deadline";
import { readWorkspaceSelection, rememberWorkspaceSelection } from "@/lib/workspace-selection";

export type WorkspaceCapability = Database["public"]["Enums"]["workspace_capability"];
export type WorkspaceRole = Database["public"]["Enums"]["workspace_role"];

export type WorkspaceAccess = {
  event_id: string;
  event_name: string;
  wedding_date: string | null;
  owner_id: string;
  is_owner: boolean;
  workspace_role: WorkspaceRole | null;
  effective_capabilities: WorkspaceCapability[];
};

type WorkspaceState = {
  workspaces: WorkspaceAccess[];
  activeWorkspace: WorkspaceAccess | null;
  activeEventId: string | null;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  isOwner: boolean;
  can: (capability: WorkspaceCapability) => boolean;
  selectWorkspace: (eventId: string) => void;
  refresh: () => Promise<void>;
  saveEventDetail: (
    field: "wedding_date" | "event_name",
    original: string | null,
    next: string | null,
    signal: AbortSignal,
  ) => Promise<boolean>;
  refreshAndSelectWorkspace: (eventId: string, signal: AbortSignal) => Promise<boolean>;
};

const WorkspaceContext = createContext<WorkspaceState | undefined>(undefined);
const EMPTY_WORKSPACES: WorkspaceAccess[] = [];

// In list_my_workspace_access only administrators get non-owned events
// without an explicit membership. Cached rows may predate a role change.
function canAccessWorkspace(row: WorkspaceAccess, isAdmin: boolean) {
  return row.is_owner || !!row.workspace_role || isAdmin;
}

const queryKey = (userId: string | null | undefined) => ["workspace-access", userId] as const;

async function fetchWorkspaceAccess({
  signal,
}: {
  signal: AbortSignal;
}): Promise<WorkspaceAccess[]> {
  const { data, error } = await withRequestDeadline(
    (request) => supabase.rpc("list_my_workspace_access").abortSignal(request),
    signal,
  );
  if (error) throw error;
  return (data ?? []).map((workspace) => ({
    ...workspace,
    wedding_date: workspace.wedding_date ?? null,
    workspace_role: workspace.workspace_role ?? null,
    effective_capabilities: workspace.effective_capabilities ?? [],
  }));
}

const accessReadOptions = {
  queryFn: fetchWorkspaceAccess,
  // Keep usable rows during background refresh, never across a new login.
  gcTime: 0,
  retry: false,
  networkMode: "always",
  refetchOnReconnect: true,
} as const;

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { user, isAdmin } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  const query = useQuery<WorkspaceAccess[], Error>({
    ...accessReadOptions,
    queryKey: queryKey(userId),
    enabled: !!userId,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });

  const workspaces = useMemo(
    () => query.data?.filter((row) => canAccessWorkspace(row, isAdmin)) ?? EMPTY_WORKSPACES,
    [query.data, isAdmin],
  );
  // Role changes must not restart the single-use invitation effect.
  const currentAdmin = useRef(isAdmin);
  useLayoutEffect(() => {
    currentAdmin.current = isAdmin;
  }, [isAdmin]);
  const hasWorkspaceData = !!query.data;

  useEffect(() => {
    setSelectedEventId(userId ? (readWorkspaceSelection(userId) ?? null) : null);
  }, [userId]);

  const activeWorkspace = useMemo(() => {
    // The access RPC is ordered by UUID and may include every wedding for an admin.
    return (
      workspaces.find((workspace) => workspace.event_id === selectedEventId) ??
      workspaces.find((workspace) => workspace.is_owner) ??
      workspaces[0] ??
      null
    );
  }, [selectedEventId, workspaces]);

  useEffect(() => {
    if (selectedEventId && activeWorkspace && selectedEventId !== activeWorkspace.event_id) {
      setSelectedEventId(activeWorkspace.event_id);
    }
  }, [selectedEventId, activeWorkspace]);

  useEffect(() => {
    if (!userId || !activeWorkspace) return;
    // Another tab may have selected a workspace while this tab was still
    // loading. Only persist the fallback if the stored selection is unchanged.
    const stored = readWorkspaceSelection(userId);
    if (stored === null || stored === selectedEventId) {
      rememberWorkspaceSelection(userId, activeWorkspace.event_id);
    }
  }, [activeWorkspace, selectedEventId, userId]);

  const selectWorkspace = useCallback(
    (eventId: string) => {
      if (!workspaces.some((workspace) => workspace.event_id === eventId)) return;
      setSelectedEventId(eventId);
      if (userId) rememberWorkspaceSelection(userId, eventId);
    },
    [userId, workspaces],
  );

  const refresh = useCallback(async () => {
    if (!userId) return;
    await queryClient.invalidateQueries({ queryKey: queryKey(userId) });
  }, [queryClient, userId]);

  const saveEventDetail = useCallback<WorkspaceState["saveEventDetail"]>(
    async (field, original, next, signal) => {
      if (
        !userId ||
        !activeWorkspace?.effective_capabilities.includes("event_edit") ||
        signal.aborted
      )
        return false;
      const eventId = activeWorkspace.event_id;
      const key = queryKey(userId);
      const change =
        field === "event_name" ? { event_name: next?.trim() ?? "" } : { wedding_date: next };
      if (change.event_name === "") return false;
      try {
        // Only guard the field being edited. Another editor may change the other one.
        const update = supabase.from("events").update(change).eq("id", eventId);
        const scoped = original === null ? update.is(field, null) : update.eq(field, original);
        const { data, error } = await scoped
          .select("id,wedding_date,event_name")
          .abortSignal(signal)
          .maybeSingle();
        if (error) throw error;
        if (signal.aborted || !data || data.id !== eventId || data[field] !== change[field])
          return false;

        // A list refresh started before the write must not restore the old value.
        await queryClient.cancelQueries({ queryKey: key, exact: true });
        if (signal.aborted) return false;
        queryClient.setQueryData<WorkspaceAccess[]>(key, (rows) =>
          rows?.map((row) =>
            row.event_id === eventId && row[field] === original ? { ...row, ...change } : row,
          ),
        );
        return true;
      } finally {
        void queryClient.invalidateQueries({ queryKey: key, exact: true });
      }
    },
    [activeWorkspace, queryClient, userId],
  );

  const refreshAndSelectWorkspace = useCallback(
    async (eventId: string, signal: AbortSignal) => {
      if (!userId || signal.aborted) return false;
      // A list request started at sign-in can predate acceptance. Don't reuse its result.
      const key = queryKey(userId);
      await queryClient.cancelQueries({ queryKey: key, exact: true });
      if (signal.aborted) return false;
      const cancel = () => void queryClient.cancelQueries({ queryKey: key, exact: true });
      signal.addEventListener("abort", cancel, { once: true });
      const latest = await queryClient
        .fetchQuery({ ...accessReadOptions, queryKey: key })
        .finally(() => signal.removeEventListener("abort", cancel));
      const exists = latest.some(
        (workspace) =>
          workspace.event_id === eventId && canAccessWorkspace(workspace, currentAdmin.current),
      );
      if (!exists || signal.aborted) return false;
      setSelectedEventId(eventId);
      rememberWorkspaceSelection(userId, eventId);
      return true;
    },
    [queryClient, userId],
  );

  const value = useMemo<WorkspaceState>(() => {
    const capabilities = new Set(activeWorkspace?.effective_capabilities ?? []);
    return {
      workspaces,
      activeWorkspace,
      activeEventId: activeWorkspace?.event_id ?? null,
      loading: query.isLoading && !hasWorkspaceData,
      refreshing: query.isFetching && hasWorkspaceData,
      error: query.error && !hasWorkspaceData ? query.error : null,
      isOwner: !!activeWorkspace?.is_owner,
      can: (capability) => capabilities.has(capability),
      selectWorkspace,
      refresh,
      saveEventDetail,
      refreshAndSelectWorkspace,
    };
  }, [
    activeWorkspace,
    hasWorkspaceData,
    query.error,
    query.isFetching,
    query.isLoading,
    refresh,
    saveEventDetail,
    refreshAndSelectWorkspace,
    selectWorkspace,
    workspaces,
  ]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used within WorkspaceProvider");
  return ctx;
}
