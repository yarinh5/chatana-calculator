import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";

type TaskNoticeRow = {
  id: string;
  event_id: string;
  title: string;
  due_date: string | null;
  status: string;
};

export type TaskNotice = { id: string; title: string; dueDate: string; done: boolean };

export function useTaskNoticeSource(
  userId: string | null,
  eventId: string | null,
  canView: boolean,
) {
  const enabled = !!userId && !!eventId && canView;
  const query = useQuery<TaskNotice[], Error>({
    queryKey: ["task-notices", userId, eventId],
    enabled,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await allOverviewRows<TaskNoticeRow>((from, to) =>
        supabase
          .rpc("list_workspace_tasks", { _event_id: eventId }, { count: "exact" })
          .select("id,event_id,title,due_date,status")
          .order("id", { ascending: true })
          .range(from, to),
      );
      if (
        rows.some(
          (row, index) =>
            !row.id ||
            (index > 0 && row.id <= rows[index - 1].id) ||
            row.event_id !== eventId ||
            typeof row.title !== "string" ||
            !["todo", "in_progress", "done"].includes(row.status) ||
            (row.due_date !== null && typeof row.due_date !== "string"),
        )
      ) {
        throw new Error("Invalid task notice source");
      }
      return rows
        .filter((row): row is TaskNoticeRow & { due_date: string } => !!row.due_date)
        .map((row) => ({
          id: row.id,
          title: row.title,
          dueDate: row.due_date,
          done: row.status === "done",
        }));
    },
  });

  return {
    tasks: enabled && !query.error && !query.isFetching ? (query.data ?? null) : null,
    loading: enabled && query.isPending,
    error: enabled && !!query.error,
  };
}
