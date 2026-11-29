import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import type { WorkspaceAccess } from "@/hooks/useWorkspace";
import { taskAssigneeOptions } from "@/lib/task-assignees";

type MemberRow = Database["public"]["Functions"]["list_workspace_members"]["Returns"][number];

/** Manager-only member RPC; other participants can identify just themselves and the owner. */
export function useTaskAssignees(
  workspace: WorkspaceAccess | null,
  userId: string | null,
  isAdmin: boolean,
) {
  const canListMembers = !!workspace && !!userId && (workspace.is_owner || isAdmin);
  const query = useQuery<MemberRow[], Error>({
    queryKey: ["task-assignees", userId, workspace?.event_id],
    enabled: canListMembers,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!workspace) throw new Error("Missing workspace");
      const { data, error } = await supabase.rpc("list_workspace_members", {
        _event_id: workspace.event_id,
      });
      if (error) throw error;
      return data ?? [];
    },
  });

  return {
    options: taskAssigneeOptions(
      userId,
      workspace?.owner_id ?? null,
      query.error ? [] : (query.data ?? []),
      canListMembers,
    ),
    loading: canListMembers && query.isPending,
    error: canListMembers ? query.error : null,
    refresh: async () => {
      if (canListMembers) await query.refetch();
    },
  };
}
