import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { parseDateISO, type WeddingTask } from "@/lib/task-domain";

type TaskNoticeRow = {
  id: string;
  event_id: string;
  title: string;
  due_date: string | null;
  status: WeddingTask["status"];
};

export type TaskNotice = { id: string; title: string; dueDate: string; done: boolean };

export function useTaskNoticeSource(
  userId: string | null,
  eventId: string | null,
  canView: boolean,
) {
  const enabled = !!userId && !!eventId && canView;
  const query = useQuery({
    // Detach from the old request (including retries) when the role loses task access.
    queryKey: ["task-notices", userId, enabled ? eventId : null],
    enabled,
    refetchOnWindowFocus: true,
    refetchInterval: enabled ? 60_000 : false,
    queryFn: async ({ signal }) => {
      if (!enabled || !eventId) throw new Error("Task access unavailable");
      const rows = await allOverviewRows<Omit<TaskNoticeRow, "status"> & { status: string }>(
        (from, to) =>
          supabase
            .rpc("list_workspace_tasks", { _event_id: eventId }, { count: "exact" })
            .select("id,event_id,title,due_date,status")
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
      );
      if (
        !rows.every(
          (row, index): row is TaskNoticeRow =>
            !!row.id &&
            (index === 0 || row.id > rows[index - 1].id) &&
            row.event_id === eventId &&
            typeof row.title === "string" &&
            ["todo", "in_progress", "done"].includes(row.status) &&
            (row.due_date === null || !!parseDateISO(row.due_date)),
        )
      ) {
        throw new Error("Invalid task notice source");
      }
      return rows;
    },
  });

  return {
    query,
    tasks:
      enabled && !query.error && !query.isFetching && query.data
        ? query.data
            .filter((row): row is TaskNoticeRow & { due_date: string } => !!row.due_date)
            .map((row): TaskNotice => ({
              id: row.id,
              title: row.title,
              dueDate: row.due_date,
              done: row.status === "done",
            }))
        : null,
    loading: enabled && query.isPending,
    error: enabled && !!query.error,
  };
}
