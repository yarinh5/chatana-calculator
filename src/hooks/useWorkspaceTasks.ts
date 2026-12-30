import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  appendTaskPage,
  parseTaskMutation,
  parseWorkspaceTasks,
  taskMatchesReadback,
  type StoredWeddingTask,
} from "@/lib/task-persistence";
import type { WeddingTask } from "@/lib/task-domain";

const PAGE_SIZE = 500;
type WriteResult = { ok: boolean; ambiguous: boolean; message: string };

async function fetchTasks(eventId: string, signal?: AbortSignal): Promise<StoredWeddingTask[]> {
  let rows: StoredWeddingTask[] = [];
  let count: number | null = null;
  for (;;) {
    const offset = rows.length;
    const request = supabase
      .rpc("list_workspace_tasks", { _event_id: eventId }, { count: "exact" })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    const response = await (signal ? request.abortSignal(signal) : request);
    if (response.error) throw response.error;
    if (response.count === null || (count !== null && response.count !== count)) {
      throw new Error("ספירת המשימות השתנתה בזמן הטעינה. רעננו ונסו שוב.");
    }
    count = response.count;
    const page = parseWorkspaceTasks(response.data, eventId);
    rows = appendTaskPage(rows, page, count);
    if (rows.length === count) return rows;
    if (page.length === 0) throw new Error("רשימת המשימות שחזרה מהשרת חלקית.");
  }
}

function failureMessage(reason: unknown, fallback: string): string {
  if (
    reason &&
    typeof reason === "object" &&
    "code" in reason &&
    (reason.code === "PT409" || reason.code === "40001")
  ) {
    return "המשימה השתנתה במקום אחר. העריכה שלכם נשארה בטופס; סגרו ופתחו את המשימה מחדש לפני שמירה.";
  }
  if (reason && typeof reason === "object" && "code" in reason && reason.code === "23505") {
    return "כבר קיימת משימה או תבנית זהה. רעננו את הרשימה ובדקו לפני ניסיון נוסף.";
  }
  return fallback;
}

function isServerRejection(reason: unknown): boolean {
  if (!reason || typeof reason !== "object" || !("code" in reason)) return false;
  const code = reason.code;
  return typeof code === "string" && (/^[A-Z0-9]{5}$/.test(code) || code.startsWith("PGRST"));
}

export function useWorkspaceTasks(
  eventId: string,
  canViewVendor: boolean,
  canViewPayment: boolean,
) {
  const [tasks, setTasks] = useState<StoredWeddingTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A workspace refetch may revoke link visibility while the task form is open.
  const visibleTasks = useMemo(
    () =>
      tasks.map((row) => ({
        ...row,
        vendorId: canViewVendor ? row.vendorId : null,
        paymentId: canViewPayment ? row.paymentId : null,
      })),
    [tasks, canViewVendor, canViewPayment],
  );
  const linkVisibility = useRef({ canViewVendor, canViewPayment });
  const tasksRef = useRef<StoredWeddingTask[]>([]);
  const mounted = useRef(true);
  const generation = useRef(0);
  const pendingGeneration = useRef<number | null>(null);
  const activeRead = useRef<{ controller: AbortController; background: boolean } | null>(null);

  const publish = useCallback((rows: StoredWeddingTask[]) => {
    tasksRef.current = rows;
    setTasks(rows);
  }, []);

  const refresh = useCallback(
    async (background = false): Promise<StoredWeddingTask[] | null> => {
      if (!mounted.current || loading || pendingGeneration.current !== null) return null;
      const previous = activeRead.current;
      // An explicit verification or a permissions change needs a fresh snapshot.
      if (previous && (background || !previous.background)) return null;
      previous?.controller.abort();
      const controller = new AbortController();
      activeRead.current = { controller, background };
      if (!background) setRefreshing(true);
      try {
        const rows = await fetchTasks(eventId, controller.signal);
        if (controller.signal.aborted) return null;
        publish(rows);
        setLoadError(null);
        return rows;
      } catch {
        if (!controller.signal.aborted) {
          setLoadError(
            "לא הצלחנו לרענן את המשימות. הרשימה הישנה מוצגת לקריאה בלבד עד לרענון מוצלח.",
          );
        }
        return null;
      } finally {
        if (activeRead.current?.controller === controller) {
          activeRead.current = null;
          if (!background) setRefreshing(false);
        }
      }
    },
    [eventId, loading, publish],
  );

  useEffect(() => {
    mounted.current = true;
    const version = ++generation.current;
    pendingGeneration.current = null;
    setSaving(false);
    setRefreshing(false);
    setLoading(true);
    setLoadError(null);
    void fetchTasks(eventId).then(
      (rows) => {
        if (!mounted.current || generation.current !== version) return;
        publish(rows);
        setLoading(false);
      },
      () => {
        if (!mounted.current || generation.current !== version) return;
        setLoadError("לא הצלחנו לטעון את המשימות. נסו שוב לפני עריכה.");
        setLoading(false);
      },
    );
    return () => {
      mounted.current = false;
      activeRead.current?.controller.abort();
      activeRead.current = null;
      generation.current += 1;
    };
  }, [eventId, publish]);

  useEffect(() => {
    if (loading || saving || refreshing) return;
    const previous = linkVisibility.current;
    if (previous.canViewVendor === canViewVendor && previous.canViewPayment === canViewPayment)
      return;
    linkVisibility.current = { canViewVendor, canViewPayment };
    void refresh();
  }, [loading, saving, refreshing, canViewVendor, canViewPayment, refresh]);

  useEffect(() => {
    if (loading) return;
    const sync = () => {
      if (document.visibilityState === "visible" && navigator.onLine) void refresh(true);
    };
    const timer = window.setInterval(sync, 60_000);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("online", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("online", sync);
    };
  }, [loading, refresh]);

  function beginWrite() {
    if (!mounted.current || pendingGeneration.current !== null || loading || loadError) return null;
    const read = activeRead.current;
    if (read && !read.background) return null;
    // A pre-write read must never replace the confirmation or its readback.
    read?.controller.abort();
    activeRead.current = null;
    pendingGeneration.current = generation.current;
    setSaving(true);
    return generation.current;
  }

  async function reloadAfterWrite(version: number, writeConfirmed = true): Promise<void> {
    try {
      const rows = await fetchTasks(eventId);
      if (!mounted.current || generation.current !== version) return;
      publish(rows);
      setLoadError(null);
    } catch {
      if (mounted.current && generation.current === version) {
        setLoadError(
          writeConfirmed
            ? "הכתיבה הצליחה אך רענון הרשימה נכשל. המשימות מוצגות לקריאה בלבד עד לרענון מוצלח."
            : "השרת דחה את הפעולה וגם רענון הרשימה נכשל. המשימות מוצגות לקריאה בלבד עד לרענון מוצלח.",
        );
      }
    }
  }

  function active(version: number): boolean {
    return mounted.current && generation.current === version;
  }

  async function save(
    task: WeddingTask,
    expectedVersion: number | null,
    changes = { vendor: false, payment: false },
  ): Promise<WriteResult> {
    const version = beginWrite();
    if (version === null) {
      return { ok: false, ambiguous: false, message: "המשימות עדיין נטענות או נשמרות." };
    }
    try {
      // A masked ID is indistinguishable from an empty one. Only send IDs explicitly
      // selected in the editor. On creation there is no previous link to preserve.
      const creating = expectedVersion === null;
      const fields = {
        _event_id: eventId,
        _task_id: task.id,
        // Postgres accepts NULL for these inputs; generated RPC argument types omit nullability.
        _expected_version: expectedVersion as number,
        _title: task.title,
        _due_date: task.dueDate as string,
        _priority: task.priority,
        _status: task.status,
        _category: task.category,
        _assignee_user_id: task.assigneeUserId as string,
        _vendor_id: (creating || changes.vendor ? task.vendorId : null) as string,
        _payment_id: (creating || changes.payment ? task.paymentId : null) as string,
      };
      const { data, error } = creating
        ? await supabase.rpc("save_workspace_task", {
            ...fields,
            _template_key: task.templateKey as string,
          })
        : await supabase.rpc("edit_workspace_task", {
            ...fields,
            _change_vendor: changes.vendor,
            _change_payment: changes.payment,
          });
      if (error && isServerRejection(error)) {
        await reloadAfterWrite(version, false);
        return {
          ok: false,
          ambiguous: false,
          message: failureMessage(error, "שמירת המשימה נדחתה. בדקו את הפרטים ונסו שוב."),
        };
      }
      if (error) throw error;
      const storedVersion = parseTaskMutation(data, task.id);
      if (!active(version)) return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
      publish(
        [
          ...tasksRef.current.filter((row) => row.id !== task.id),
          { ...task, version: storedVersion },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
      await reloadAfterWrite(version);
      return { ok: true, ambiguous: false, message: "המשימה נשמרה." };
    } catch (reason) {
      try {
        const rows = await fetchTasks(eventId);
        if (!active(version))
          return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
        publish(rows);
        const found = rows.find((row) => row.id === task.id);
        // A null link on readback can also mean that visibility was revoked.
        // Even a newer version might be another editor's payment replacement.
        if (
          expectedVersion !== null &&
          ((changes.payment && task.paymentId === null) ||
            (changes.vendor && task.vendorId === null))
        ) {
          return {
            ok: false,
            ambiguous: true,
            message: "לא התקבל אישור להסרת השיוך. הרשימה רועננה. בדקו את המשימה לפני ניסיון נוסף.",
          };
        }
        if (
          found &&
          (expectedVersion === null || found.version > expectedVersion) &&
          taskMatchesReadback(
            task,
            found,
            expectedVersion === null ? canViewVendor : changes.vendor,
            expectedVersion === null ? canViewPayment : changes.payment,
          )
        ) {
          return { ok: true, ambiguous: false, message: "המשימה נמצאה שמורה לאחר בדיקה חוזרת." };
        }
      } catch {
        if (active(version))
          setLoadError("תוצאת השמירה אינה ידועה. רעננו את הרשימה לפני פעולה נוספת.");
        return {
          ok: false,
          ambiguous: true,
          message: "תוצאת השמירה אינה ידועה. ניסיון חוזר ישתמש באותו מזהה ובאותם פרטים.",
        };
      }
      return {
        ok: false,
        ambiguous: expectedVersion === null,
        message: failureMessage(reason, "שמירת המשימה נכשלה. הטופס נשאר פתוח לבדיקה."),
      };
    } finally {
      if (pendingGeneration.current === version) pendingGeneration.current = null;
      if (active(version)) setSaving(false);
    }
  }

  async function setStatus(
    task: StoredWeddingTask,
    status: WeddingTask["status"],
  ): Promise<WriteResult> {
    const version = beginWrite();
    if (version === null) {
      return { ok: false, ambiguous: false, message: "המשימות עדיין נטענות או נשמרות." };
    }
    try {
      const { data, error } = await supabase.rpc("set_workspace_task_status", {
        _event_id: eventId,
        _task_id: task.id,
        _expected_version: task.version,
        _status: status,
      });
      if (error && isServerRejection(error)) {
        await reloadAfterWrite(version, false);
        return {
          ok: false,
          ambiguous: false,
          message: failureMessage(error, "שינוי המצב נדחה על ידי השרת."),
        };
      }
      if (error) throw error;
      const storedVersion = parseTaskMutation(data, task.id);
      if (!active(version)) return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
      publish(
        tasksRef.current.map((row) =>
          row.id === task.id ? { ...row, status, version: storedVersion } : row,
        ),
      );
      await reloadAfterWrite(version);
      return { ok: true, ambiguous: false, message: "מצב המשימה עודכן." };
    } catch (reason) {
      try {
        const rows = await fetchTasks(eventId);
        if (!active(version))
          return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
        publish(rows);
        const found = rows.find((row) => row.id === task.id);
        if (found && found.version > task.version && found.status === status) {
          return { ok: true, ambiguous: false, message: "מצב המשימה עודכן ואומת." };
        }
      } catch {
        if (active(version))
          setLoadError("תוצאת שינוי המצב אינה ידועה. רעננו את הרשימה לפני פעולה נוספת.");
        return {
          ok: false,
          ambiguous: true,
          message: "לא הצלחנו לאמת את שינוי המצב. רעננו לפני ניסיון נוסף.",
        };
      }
      return { ok: false, ambiguous: false, message: failureMessage(reason, "שינוי המצב נכשל.") };
    } finally {
      if (pendingGeneration.current === version) pendingGeneration.current = null;
      if (active(version)) setSaving(false);
    }
  }

  async function remove(task: StoredWeddingTask): Promise<WriteResult> {
    const version = beginWrite();
    if (version === null) {
      return { ok: false, ambiguous: false, message: "המשימות עדיין נטענות או נשמרות." };
    }
    try {
      const { data, error } = await supabase.rpc("delete_workspace_task", {
        _event_id: eventId,
        _task_id: task.id,
        _expected_version: task.version,
      });
      if ((error && isServerRejection(error)) || (!error && data !== true)) {
        await reloadAfterWrite(version, false);
        return {
          ok: false,
          ambiguous: false,
          message: failureMessage(error, "המחיקה נדחתה או לא אושרה על ידי השרת."),
        };
      }
      if (error) throw error;
      if (!active(version)) return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
      publish(tasksRef.current.filter((row) => row.id !== task.id));
      await reloadAfterWrite(version);
      return { ok: true, ambiguous: false, message: "המשימה נמחקה." };
    } catch (reason) {
      try {
        const rows = await fetchTasks(eventId);
        if (!active(version))
          return { ok: false, ambiguous: false, message: "סביבת העבודה השתנתה." };
        publish(rows);
        if (!rows.some((row) => row.id === task.id)) {
          return { ok: true, ambiguous: false, message: "מחיקת המשימה אומתה ברענון." };
        }
      } catch {
        if (active(version))
          setLoadError("תוצאת המחיקה אינה ידועה. רעננו את הרשימה לפני פעולה נוספת.");
        return {
          ok: false,
          ambiguous: true,
          message: "לא הצלחנו לאמת את המחיקה. רעננו לפני ניסיון נוסף.",
        };
      }
      return {
        ok: false,
        ambiguous: false,
        message: failureMessage(reason, "מחיקת המשימה נכשלה."),
      };
    } finally {
      if (pendingGeneration.current === version) pendingGeneration.current = null;
      if (active(version)) setSaving(false);
    }
  }

  return {
    tasks: visibleTasks,
    loading,
    refreshing,
    loadError,
    saving,
    refresh,
    save,
    setStatus,
    remove,
  };
}
