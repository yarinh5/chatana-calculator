import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { resolveTaskNoticeTarget } from "@/lib/notifications";
import {
  CalendarDays,
  CheckCircle2,
  Clock3,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { WorkspaceLoadError } from "@/components/WorkspaceLoadError";
import { WeddingDetailControl } from "@/components/wedding/WeddingDetailControl";
import { useAuth } from "@/hooks/use-auth";
import { useSubscription } from "@/hooks/useSubscription";
import { useTaskAssignees } from "@/hooks/useTaskAssignees";
import { useVendors } from "@/hooks/useVendors";
import { useWorkspace } from "@/hooks/useWorkspace";
import { useWorkspaceTasks } from "@/hooks/useWorkspaceTasks";
import {
  useWorkspaceLinkOptions,
  type WorkspacePaymentOption,
} from "@/hooks/useWorkspaceLinkOptions";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { newSecureUuid } from "@/lib/secure-uuid";
import type { TaskAssigneeOption } from "@/lib/task-assignees";
import {
  checklistForWedding,
  daysUntilDate,
  groupTasksForTimeline,
  parseDateISO,
  saveTaskDraft,
  summarizeTasks,
  tasksForCalendarDate,
  type WeddingTask,
} from "@/lib/task-domain";
import { taskMatchesReadback } from "@/lib/task-persistence";

type View = "list" | "calendar" | "timeline";
const PRIORITY = { low: "נמוכה", medium: "רגילה", high: "גבוהה" } as const;
const STATUS = { todo: "לביצוע", in_progress: "בתהליך", done: "הושלמה" } as const;
type VendorOption = { id: string; name: string };
const EMPTY_FORM = {
  title: "",
  dueDate: "",
  priority: "medium" as WeddingTask["priority"],
  status: "todo" as WeddingTask["status"],
  category: "כללי",
  assigneeUserId: "",
  // Undefined leaves the stored link untouched. An empty selection explicitly clears it.
  vendorId: undefined as string | undefined,
  paymentId: undefined as string | undefined,
};

export default function Tasks() {
  const { user, isAdmin } = useAuth();
  const workspace = useWorkspace();
  const subscription = useSubscription(workspace.activeEventId, { includeExpenseCount: false });
  const canViewVendors = !!workspace.activeWorkspace && workspace.can("vendors_view");
  const canViewPaymentSources =
    !!workspace.activeWorkspace &&
    workspace.can("expenses_view") &&
    workspace.can("payments_view") &&
    subscription.canUsePayments;
  const vendors = useVendors(workspace.activeEventId, { canView: canViewVendors, canEdit: false });
  const assignees = useTaskAssignees(workspace.activeWorkspace, user?.id ?? null, isAdmin);
  const links = useWorkspaceLinkOptions(workspace.activeEventId, user?.id ?? null, {
    canViewExpenses: canViewPaymentSources,
    canViewPayments: canViewPaymentSources,
    isPremiumActive: subscription.canUsePayments,
  });
  if (workspace.loading) return <State title="טוענים סביבת עבודה" />;
  if (workspace.error) return <WorkspaceLoadError />;
  if (!workspace.activeWorkspace) return <State title="אין סביבת עבודה פעילה" />;
  if (!workspace.can("tasks_view"))
    return <State title="אין לך הרשאה לצפות במשימות בסביבת העבודה הזו" />;
  return (
    <div dir="rtl" className="min-h-screen bg-background text-foreground">
      <AppTopBar subscription={subscription} />
      <TaskPlanner
        key={`${user?.id}:${workspace.activeEventId}`}
        eventId={workspace.activeEventId!}
        weddingDate={workspace.activeWorkspace.wedding_date}
        eventName={workspace.activeWorkspace.event_name}
        canEditDate={workspace.can("event_edit") && subscription.canEdit}
        canEditPermission={workspace.can("tasks_edit") && subscription.canEdit}
        canViewVendor={canViewVendors}
        canViewPayment={canViewPaymentSources}
        loadingPermission={subscription.loading}
        permissionError={!!subscription.error}
        vendorOptions={
          canViewVendors && !vendors.loading && !vendors.error
            ? vendors.vendors.map((vendor) => ({ id: vendor.id, name: vendor.business_name }))
            : undefined
        }
        paymentOptions={links.payments.options ?? undefined}
        expenseOptions={links.expenses.options ?? undefined}
        vendorLoading={canViewVendors && vendors.loading}
        vendorError={canViewVendors && !!vendors.error}
        onVendorRetry={vendors.refresh}
        paymentLoading={links.payments.loading}
        paymentError={!!links.payments.error || !!links.expenses.error}
        onPaymentRetry={() => {
          void links.expenses.refresh();
          void links.payments.refresh();
        }}
        assigneeOptions={assignees.options}
        assigneeLoading={assignees.loading}
        assigneeError={!!assignees.error}
        onAssigneeRetry={assignees.refresh}
      />
    </div>
  );
}

function State({ title }: { title: string }) {
  return (
    <div
      dir="rtl"
      className="flex min-h-screen items-center justify-center bg-background p-4 text-center text-foreground"
    >
      {title}
    </div>
  );
}

function TaskPlanner({
  eventId,
  weddingDate,
  eventName,
  canEditDate,
  canEditPermission,
  canViewVendor,
  canViewPayment,
  loadingPermission,
  permissionError,
  vendorOptions,
  paymentOptions,
  expenseOptions,
  vendorLoading,
  vendorError,
  onVendorRetry,
  paymentLoading,
  paymentError,
  onPaymentRetry,
  assigneeOptions,
  assigneeLoading,
  assigneeError,
  onAssigneeRetry,
}: {
  eventId: string;
  weddingDate: string | null;
  eventName: string;
  canEditDate: boolean;
  canEditPermission: boolean;
  canViewVendor: boolean;
  canViewPayment: boolean;
  loadingPermission: boolean;
  permissionError: boolean;
  vendorOptions?: VendorOption[];
  paymentOptions?: WorkspacePaymentOption[];
  expenseOptions?: { id: string; name: string }[];
  vendorLoading: boolean;
  vendorError: boolean;
  onVendorRetry: () => Promise<unknown>;
  paymentLoading: boolean;
  paymentError: boolean;
  onPaymentRetry: () => void;
  assigneeOptions: TaskAssigneeOption[];
  assigneeLoading: boolean;
  assigneeError: boolean;
  onAssigneeRetry: () => Promise<void>;
}) {
  const taskStore = useWorkspaceTasks(eventId, canViewVendor, canViewPayment);
  const tasks = taskStore.tasks;
  const canEdit =
    canEditPermission &&
    !taskStore.loading &&
    !taskStore.loadError &&
    !taskStore.saving &&
    !taskStore.refreshing;
  const [view, setView] = useState<View>("list");
  const location = useLocation();
  const target = resolveTaskNoticeTarget(location.state, eventId, tasks);
  const targetCard = useRef<HTMLElement>(null);
  const handledNotice = useRef<string | null>(null);
  const ready = !taskStore.loading && !taskStore.loadError && !taskStore.refreshing;
  useEffect(() => {
    if (!ready || !target.taskId || !targetCard.current || handledNotice.current === location.key)
      return;
    handledNotice.current = location.key;
    targetCard.current.focus({ preventScroll: true });
    targetCard.current.scrollIntoView({ block: "center" });
  }, [ready, target.taskId, location.key]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const original = editingId ? tasks.find((task) => task.id === editingId) : undefined;
  const vendorId = canViewVendor ? (form.vendorId ?? original?.vendorId ?? "") : "";
  const paymentId = canViewPayment ? (form.paymentId ?? original?.paymentId ?? "") : "";
  const hiddenLinkEdit =
    (!canViewVendor && form.vendorId !== undefined) ||
    (!canViewPayment && form.paymentId !== undefined);
  const editingVersionRef = useRef<number | null>(null);
  const [editorKey, setEditorKey] = useState<number | null>(null);
  const dueDateInput = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState<{
    kind: "error" | "notice" | "date";
    message: string;
  } | null>(null);
  const showError = (message: string) => setFeedback({ kind: "error", message });
  const showNotice = (message: string) => setFeedback({ kind: "notice", message });
  const createIdRef = useRef<string | null>(null);
  const pendingCreateRef = useRef<WeddingTask | null>(null);
  const checklistIdsRef = useRef(new Map<string, string>());
  const mountedRef = useRef(true);
  const today = useIsraelToday();
  const [month, setMonth] = useState(() => today.slice(0, 7));
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const daysToWedding = daysUntilDate(weddingDate, today);
  const summary = summarizeTasks(tasks, today);
  const sorted = useMemo(
    () =>
      [...tasks].sort(
        (a, b) =>
          (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31") ||
          a.title.localeCompare(b.title, "he"),
      ),
    [tasks],
  );
  const timeline = useMemo(() => groupTasksForTimeline(tasks), [tasks]);

  function openEditor() {
    // Native date segments survive a React value of "" across two undated drafts.
    setEditorKey((previous) => (previous ?? 0) + 1);
    setFeedback(null);
  }

  async function saveTask() {
    if (!canEdit || hiddenLinkEdit) return;
    // A partially edited native date and an intentionally cleared one both have value="".
    const input = dueDateInput.current;
    if (input && (input.validity.badInput || (input.value && !parseDateISO(input.value)))) {
      setFeedback({ kind: "date", message: "השלימו תאריך יעד תקין או נקו את השדה כולו." });
      input.focus();
      return;
    }
    setFeedback(null);
    const current = original;
    const next: WeddingTask = pendingCreateRef.current ?? {
      id: editingId ?? (createIdRef.current ??= newSecureUuid()),
      templateKey: editingId ? (current?.templateKey ?? null) : null,
      title: form.title.trim(),
      dueDate: form.dueDate || null,
      priority: form.priority,
      status: form.status,
      category: form.category.trim() || "כללי",
      assigneeUserId: form.assigneeUserId || null,
      vendorId: vendorId || null,
      paymentId: paymentId || null,
    };
    try {
      if (!pendingCreateRef.current) {
        saveTaskDraft(
          tasks,
          next,
          editingId,
          [
            ...(vendorOptions?.map((vendor) => vendor.id) ?? []),
            ...(current?.vendorId === next.vendorId && next.vendorId ? [next.vendorId] : []),
          ],
          [
            ...(paymentOptions?.map((payment) => payment.id) ?? []),
            ...(current?.paymentId === next.paymentId && next.paymentId ? [next.paymentId] : []),
          ],
          [
            ...assigneeOptions.map((assignee) => assignee.id),
            ...(current?.assigneeUserId === next.assigneeUserId && next.assigneeUserId
              ? [next.assigneeUserId]
              : []),
          ],
        );
      }
      if (editingId && !current) throw new Error("המשימה כבר אינה זמינה. רעננו את הרשימה.");
      if (editingId && editingVersionRef.current === null) {
        throw new Error("גרסת המשימה אינה זמינה. פתחו אותה מחדש לפני שמירה.");
      }
      const result = await taskStore.save(next, editingId ? editingVersionRef.current : null, {
        vendor: form.vendorId !== undefined,
        payment: form.paymentId !== undefined,
      });
      if (!mountedRef.current) return;
      if (!result.ok) {
        if (!editingId && result.ambiguous) pendingCreateRef.current = next;
        showError(result.message);
        return;
      }
      createIdRef.current = null;
      pendingCreateRef.current = null;
      setForm(EMPTY_FORM);
      setEditingId(null);
      editingVersionRef.current = null;
      setEditorKey(null);
      showNotice(result.message);
    } catch (reason) {
      showError(reason instanceof Error ? reason.message : "שמירת המשימה נכשלה");
    }
  }

  async function verifyPendingCreate() {
    const pending = pendingCreateRef.current;
    if (!pending) return;
    const refreshed = await taskStore.refresh();
    if (!mountedRef.current) return;
    if (!refreshed) {
      showError("לא הצלחנו לבדוק אם המשימה נשמרה. נסו שוב מאוחר יותר.");
      return;
    }
    const stored = refreshed.find((task) => task.id === pending.id);
    if (stored && taskMatchesReadback(pending, stored, canViewVendor, canViewPayment)) {
      pendingCreateRef.current = null;
      createIdRef.current = null;
      setEditorKey(null);
      setForm(EMPTY_FORM);
      showNotice("המשימה נמצאה שמורה בסביבת העבודה.");
      return;
    }
    pendingCreateRef.current = null;
    showError(
      stored
        ? "המשימה נמצאה עם פרטים שונים. סגרו את הטופס ופתחו אותה מהרשימה כדי לבדוק לפני עריכה."
        : "המשימה לא נמצאה שמורה. אפשר לבדוק את הטופס ולנסות שוב.",
    );
  }

  function editTask(task: WeddingTask) {
    if (!canEdit) return;
    const current = tasks.find((item) => item.id === task.id);
    if (!current) {
      showError("המשימה אינה זמינה עוד. רעננו את הרשימה.");
      return;
    }
    createIdRef.current = null;
    pendingCreateRef.current = null;
    setEditingId(task.id);
    editingVersionRef.current = current.version;
    setForm({
      title: task.title,
      dueDate: task.dueDate ?? "",
      priority: task.priority,
      status: task.status,
      category: task.category,
      assigneeUserId: task.assigneeUserId ?? "",
      vendorId: undefined,
      paymentId: undefined,
    });
    openEditor();
  }

  async function removeTask(task: WeddingTask) {
    if (!canEdit || !window.confirm(`למחוק את המשימה "${task.title}"?`)) return;
    const current = tasks.find((item) => item.id === task.id);
    if (!current) {
      showError("המשימה אינה זמינה עוד. רעננו את הרשימה.");
      return;
    }
    const result = await taskStore.remove(current);
    if (!mountedRef.current) return;
    if (!result.ok) {
      showError(result.message);
      return;
    }
    showNotice(result.message);
    if (editingId === task.id) {
      setEditingId(null);
      editingVersionRef.current = null;
      setEditorKey(null);
      setForm(EMPTY_FORM);
    }
  }

  async function applyChecklist() {
    if (!canEdit || !weddingDate) return;
    try {
      const templates = checklistForWedding(weddingDate, tasks);
      if (!templates.length) {
        showNotice("כל משימות התבנית כבר נמצאות ברשימה.");
        return;
      }
      let saved = 0;
      for (const template of templates) {
        const key = template.templateKey!;
        const id = checklistIdsRef.current.get(key) ?? newSecureUuid();
        checklistIdsRef.current.set(key, id);
        const result = await taskStore.save({ ...template, id }, null);
        if (!mountedRef.current) return;
        if (!result.ok) {
          showError(`${saved} משימות נוספו. ${result.message} לחצו שוב כדי להמשיך.`);
          return;
        }
        checklistIdsRef.current.delete(key);
        saved += 1;
      }
      showNotice(`${saved} משימות התבנית נשמרו.`);
    } catch (reason) {
      showError(reason instanceof Error ? reason.message : "לא ניתן להוסיף את התבנית");
    }
  }

  async function changeStatus(task: WeddingTask, status: WeddingTask["status"]) {
    if (!canEdit || status === task.status) return;
    const current = tasks.find((item) => item.id === task.id);
    if (!current) {
      showError("המשימה אינה זמינה עוד. רעננו את הרשימה.");
      return;
    }
    const result = await taskStore.setStatus(current, status);
    if (!mountedRef.current) return;
    if (!result.ok) showError(result.message);
    else showNotice(result.message);
  }

  const renderTaskCard = (task: WeddingTask) => (
    <TaskCard
      key={task.id}
      noticeRef={ready && task.id === target.taskId ? targetCard : undefined}
      task={task}
      today={today}
      canEdit={canEdit}
      vendorName={vendorOptions?.find((vendor) => vendor.id === task.vendorId)?.name}
      paymentLabel={paymentOptions?.find((payment) => payment.id === task.paymentId)?.label}
      assigneeName={assigneeOptions.find((option) => option.id === task.assigneeUserId)?.label}
      onEdit={() => editTask(task)}
      onRemove={() => void removeTask(task)}
      onStatus={(status) => void changeStatus(task, status)}
    />
  );

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 md:px-6">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">{eventName}</p>
          <h1 className="font-display text-3xl">משימות וציר זמן</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-semibold" aria-live="polite">
            {daysToWedding === null
              ? canEditDate
                ? "בחרו תאריך כדי להתחיל את הספירה לאחור"
                : "טרם נקבע תאריך לחתונה"
              : daysToWedding < 0
                ? "יום החתונה חלף"
                : daysToWedding === 0
                  ? "החתונה היום!"
                  : daysToWedding === 1
                    ? "מחר החתונה!"
                    : `${daysToWedding} ימים לחתונה`}
          </p>
          <WeddingDetailControl field="wedding_date" editable={canEditDate} />
        </div>
      </div>
      <div role="status" className="mb-5 rounded-2xl border border-gold/40 bg-gold/10 p-4 text-sm">
        המשימות נשמרות בסביבת העבודה ומשותפות לחבריה לפי הרשאותיהם.
      </div>
      {ready && target.requested && !target.taskId && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          המשימה מההתראה אינה זמינה באירוע הזה.
        </p>
      )}
      {(taskStore.loading || taskStore.refreshing) && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          {taskStore.loading ? "טוענים משימות..." : "מרעננים משימות..."}
        </p>
      )}
      {taskStore.loadError && (
        <div
          role="alert"
          className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          {taskStore.loadError}
          <button type="button" onClick={() => void taskStore.refresh()} className="mr-2 underline">
            נסה שוב
          </button>
        </div>
      )}
      {(!canEditPermission || loadingPermission || permissionError) && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          {loadingPermission
            ? "בודקים הרשאת עריכה..."
            : permissionError
              ? "מצב המנוי אינו זמין; העריכה חסומה עד לטעינה תקינה."
              : "אין הרשאת עריכה או שהמנוי במצב צפייה בלבד."}
        </p>
      )}
      <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          ["סך המשימות", summary.total],
          ["פתוחות", summary.open],
          ["הושלמו", summary.done],
          ["באיחור", summary.overdue],
          ["ב־7 ימים הקרובים", summary.dueSoon],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-border bg-card p-3">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="mt-1 text-xl font-bold tabular-nums">{value}</p>
          </div>
        ))}
      </div>
      <div className="mb-5 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!canEdit}
          onClick={() => {
            setForm(EMPTY_FORM);
            setEditingId(null);
            editingVersionRef.current = null;
            createIdRef.current = newSecureUuid();
            pendingCreateRef.current = null;
            openEditor();
          }}
          className="inline-flex items-center gap-1 rounded-full bg-gold/15 px-4 py-2 text-sm ring-1 ring-gold/40 disabled:opacity-40"
        >
          <Plus size={16} /> משימה חדשה
        </button>
        <button
          type="button"
          disabled={!canEdit || !weddingDate}
          onClick={() => void applyChecklist()}
          className="rounded-full border border-border px-4 py-2 text-sm disabled:opacity-40"
        >
          הוסף תבנית משימות לפי תאריך החתונה
        </button>
        <button
          type="button"
          disabled={taskStore.loading || taskStore.refreshing || taskStore.saving}
          onClick={() => void taskStore.refresh()}
          className="inline-flex items-center gap-1 rounded-full border border-border px-4 py-2 text-sm disabled:opacity-40"
        >
          <RefreshCw size={15} /> רענן משימות
        </button>
        <div className="mr-auto flex gap-1">
          {(["list", "calendar", "timeline"] as const).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={view === item}
              onClick={() => setView(item)}
              className={`inline-flex items-center gap-1 rounded-full px-3 py-2 text-sm ${view === item ? "bg-primary text-primary-foreground" : "border border-border"}`}
            >
              {item === "list" ? (
                <List size={15} />
              ) : item === "calendar" ? (
                <CalendarDays size={15} />
              ) : (
                <Clock3 size={15} />
              )}
              {item === "list" ? "רשימה" : item === "calendar" ? "לוח שנה" : "ציר זמן"}
            </button>
          ))}
        </div>
      </div>
      {feedback?.kind === "error" && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          {feedback.message}
        </p>
      )}
      {feedback?.kind === "notice" && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          {feedback.message}
        </p>
      )}
      {(vendorLoading || paymentLoading || assigneeLoading) && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          טוענים משתתפים, ספקים ותשלומים זמינים לקישור משימות...
        </p>
      )}
      {(vendorError || paymentError || assigneeError) && (
        <div role="alert" className="mb-4 rounded-xl border border-border bg-secondary p-3 text-sm">
          לא ניתן לטעון חלק מאפשרויות הקישור. אפשר ליצור משימה ללא שיוכים.
          <button
            type="button"
            onClick={() => {
              if (vendorError) void onVendorRetry();
              if (paymentError) onPaymentRetry();
              if (assigneeError) void onAssigneeRetry();
            }}
            className="mr-2 underline"
          >
            נסה שוב
          </button>
        </div>
      )}
      {editorKey !== null && (
        <section key={editorKey} className="mb-6 rounded-2xl border border-border bg-card p-4">
          <h2 className="mb-3 font-semibold">{editingId ? "עריכת משימה" : "משימה חדשה"}</h2>
          <fieldset
            disabled={!canEdit || !!pendingCreateRef.current}
            className="grid gap-3 sm:grid-cols-2 disabled:opacity-60"
          >
            <label className="text-sm sm:col-span-2">
              שם המשימה
              <input
                value={form.title}
                maxLength={200}
                onChange={(event) =>
                  setForm((current) => ({ ...current, title: event.target.value }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              />
            </label>
            <div className="text-sm">
              <label htmlFor="task-due-date">תאריך יעד</label>
              <input
                ref={dueDateInput}
                id="task-due-date"
                type="date"
                aria-invalid={feedback?.kind === "date"}
                aria-describedby={feedback?.kind === "date" ? "task-date-error" : undefined}
                value={form.dueDate}
                onInput={() => {
                  if (feedback?.kind === "date") setFeedback(null);
                }}
                onChange={(event) =>
                  setForm((current) => ({ ...current, dueDate: event.target.value }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              />
              {feedback?.kind === "date" && (
                <p id="task-date-error" role="alert" className="mt-1 text-sm text-destructive">
                  {feedback.message}
                </p>
              )}
            </div>
            <label className="text-sm">
              קטגוריה
              <input
                value={form.category}
                maxLength={80}
                onChange={(event) =>
                  setForm((current) => ({ ...current, category: event.target.value }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              />
            </label>
            <label className="text-sm">
              עדיפות
              <select
                value={form.priority}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    priority: event.target.value as WeddingTask["priority"],
                  }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              >
                {Object.entries(PRIORITY).map(([key, value]) => (
                  <option key={key} value={key}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              מצב
              <select
                value={form.status}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    status: event.target.value as WeddingTask["status"],
                  }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              >
                {Object.entries(STATUS).map(([key, value]) => (
                  <option key={key} value={key}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              אחראי/ת (אופציונלי)
              <select
                value={form.assigneeUserId}
                onChange={(event) =>
                  setForm((current) => ({ ...current, assigneeUserId: event.target.value }))
                }
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
              >
                <option value="">ללא אחראי/ת</option>
                {form.assigneeUserId &&
                  !assigneeOptions.some((assignee) => assignee.id === form.assigneeUserId) && (
                    <option value={form.assigneeUserId} disabled>
                      האחראי/ת אינם זמינים
                    </option>
                  )}
                {assigneeOptions.map((assignee) => (
                  <option key={assignee.id} value={assignee.id}>
                    {assignee.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              ספק קשור {vendorOptions ? "(אופציונלי)" : "(זמין בהרשאת צפייה בספקים)"}
              <select
                value={vendorId}
                onChange={(event) =>
                  setForm((current) => ({ ...current, vendorId: event.target.value }))
                }
                disabled={!vendorOptions || !!pendingCreateRef.current}
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-60"
              >
                <option value="">{canViewVendor ? "ללא ספק" : "השיוך מוסתר"}</option>
                {vendorId && !vendorOptions?.some((vendor) => vendor.id === vendorId) && (
                  <option value={vendorId} disabled>
                    ספק מקושר אינו זמין
                  </option>
                )}
                {vendorOptions?.map((vendor) => (
                  <option key={vendor.id} value={vendor.id}>
                    {vendor.name}
                  </option>
                ))}
              </select>
              {!vendorOptions && vendorId && (
                <span className="mt-1 block text-xs text-muted-foreground">
                  רשימת הספקים אינה זמינה. השיוך הקיים יישמר בשרת.
                </span>
              )}
            </label>
            <label className="text-sm">
              תשלום קשור {paymentOptions ? "(אופציונלי)" : "(זמין ב־Premium ובהרשאת צפייה)"}
              <select
                value={paymentId}
                onChange={(event) =>
                  setForm((current) => ({ ...current, paymentId: event.target.value }))
                }
                disabled={!paymentOptions || !!pendingCreateRef.current}
                className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-60"
              >
                <option value="">{canViewPayment ? "ללא תשלום" : "השיוך מוסתר"}</option>
                {paymentId && !paymentOptions?.some((payment) => payment.id === paymentId) && (
                  <option value={paymentId} disabled>
                    תשלום מקושר אינו זמין
                  </option>
                )}
                {paymentOptions?.map((payment) => (
                  <option key={payment.id} value={payment.id}>
                    {expenseOptions?.find((expense) => expense.id === payment.expenseId)?.name ??
                      "הוצאה לא זמינה"}{" "}
                    · {payment.label}
                  </option>
                ))}
              </select>
              {!paymentOptions && paymentId && (
                <span className="mt-1 block text-xs text-muted-foreground">
                  רשימת התשלומים אינה זמינה. השיוך הקיים יישמר בשרת.
                </span>
              )}
            </label>
          </fieldset>
          {hiddenLinkEdit && canEdit && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              הרשאת הצפייה השתנתה. אפשר לבטל את שינוי השיוך המוסתר ולהמשיך עם שאר העריכה.
              <button
                type="button"
                className="ms-2 min-h-11 underline"
                onClick={() =>
                  setForm((draft) => ({
                    ...draft,
                    vendorId: canViewVendor ? draft.vendorId : undefined,
                    paymentId: canViewPayment ? draft.paymentId : undefined,
                  }))
                }
              >
                ביטול שינוי השיוך המוסתר
              </button>
            </p>
          )}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={!canEdit || hiddenLinkEdit || !!pendingCreateRef.current}
              onClick={saveTask}
              className="rounded-full bg-gold/20 px-4 py-2 text-sm font-semibold ring-1 ring-gold/40 disabled:opacity-40"
            >
              {taskStore.saving ? "שומר..." : editingId ? "שמור שינויים" : "שמור משימה"}
            </button>
            {pendingCreateRef.current && (
              <button
                type="button"
                disabled={taskStore.refreshing || taskStore.saving}
                onClick={() => void verifyPendingCreate()}
                className="rounded-full border border-border px-4 py-2 text-sm disabled:opacity-40"
              >
                בדוק אם המשימה נשמרה
              </button>
            )}
            <button
              type="button"
              disabled={taskStore.saving || !!pendingCreateRef.current}
              onClick={() => {
                setEditorKey(null);
                setEditingId(null);
                editingVersionRef.current = null;
                setFeedback(null);
                createIdRef.current = null;
              }}
              className="rounded-full border border-border px-4 py-2 text-sm"
            >
              ביטול
            </button>
          </div>
        </section>
      )}
      {!taskStore.loading && !tasks.length && !taskStore.loadError ? (
        <p className="rounded-2xl border border-dashed border-border p-8 text-center text-muted-foreground">
          עדיין אין משימות. אפשר להוסיף משימה או להתחיל מתבנית.
        </p>
      ) : taskStore.loading ? null : view === "calendar" ? (
        <TaskCalendar
          month={month}
          setMonth={setMonth}
          tasks={tasks}
          onEdit={editTask}
          canEdit={canEdit}
        />
      ) : view === "timeline" ? (
        <div className="space-y-8" aria-label="ציר זמן משימות">
          {timeline.months.map((group) => (
            <section key={group.month} aria-labelledby={`timeline-${group.month}`}>
              <h2
                id={`timeline-${group.month}`}
                className="mb-4 font-display text-xl font-semibold"
              >
                {new Date(`${group.month}-01T00:00:00Z`).toLocaleDateString("he-IL", {
                  month: "long",
                  year: "numeric",
                  timeZone: "UTC",
                })}
              </h2>
              <ol className="mr-2 border-r-2 border-gold/40 pr-4 sm:mr-4 sm:pr-6">
                {group.days.map((day) => (
                  <li key={day.date} className="relative pb-5 last:pb-0">
                    <span
                      aria-hidden="true"
                      className="absolute -right-[1.35rem] top-1 h-2.5 w-2.5 rounded-full bg-gold sm:-right-[1.85rem]"
                    />
                    <h3 className="mb-2 text-sm font-semibold">
                      {new Date(`${day.date}T00:00:00Z`).toLocaleDateString("he-IL", {
                        weekday: "long",
                        day: "numeric",
                        month: "long",
                        timeZone: "UTC",
                      })}
                    </h3>
                    <div className="grid min-w-0 gap-2">{day.tasks.map(renderTaskCard)}</div>
                  </li>
                ))}
              </ol>
            </section>
          ))}
          {timeline.undated.length > 0 && (
            <section aria-labelledby="timeline-undated">
              <h2 id="timeline-undated" className="mb-3 font-display text-xl font-semibold">
                ללא תאריך יעד
              </h2>
              <div className="grid min-w-0 gap-2">{timeline.undated.map(renderTaskCard)}</div>
            </section>
          )}
        </div>
      ) : (
        <div className="grid gap-3">{sorted.map(renderTaskCard)}</div>
      )}
    </main>
  );
}

function TaskCard({
  task,
  noticeRef,
  today,
  canEdit,
  vendorName,
  paymentLabel,
  assigneeName,
  onEdit,
  onRemove,
  onStatus,
}: {
  task: WeddingTask;
  noticeRef?: React.RefObject<HTMLElement | null>;
  today: string;
  canEdit: boolean;
  vendorName?: string;
  paymentLabel?: string;
  assigneeName?: string;
  onEdit: () => void;
  onRemove: () => void;
  onStatus: (status: WeddingTask["status"]) => void;
}) {
  const days = daysUntilDate(task.dueDate, today);
  return (
    <article
      ref={noticeRef}
      aria-current={noticeRef ? "true" : undefined}
      tabIndex={noticeRef ? -1 : undefined}
      className="mb-2 scroll-mt-24 rounded-2xl border border-border bg-card p-4 aria-current:border-gold aria-current:ring-2 aria-current:ring-gold/40"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          {noticeRef && (
            <span className="mb-1 inline-block rounded-full bg-gold/15 px-2 py-1 text-xs font-medium">
              מההתראה
            </span>
          )}
          <h3 className="font-semibold">{task.title}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {task.category} · {PRIORITY[task.priority]} ·{" "}
            {task.dueDate
              ? new Date(`${task.dueDate}T00:00:00`).toLocaleDateString("he-IL")
              : "ללא תאריך יעד"}
            {task.assigneeUserId ? ` · ${assigneeName ?? "אחראי/ת לא זמינים"}` : ""}
          </p>
          {task.vendorId && (
            <p className="text-xs text-muted-foreground">ספק: {vendorName ?? "ספק לא זמין"}</p>
          )}
          {task.paymentId && (
            <p className="text-xs text-muted-foreground">
              תשלום: {paymentLabel ?? "תשלום לא זמין"}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-secondary px-2 py-1 text-xs">{STATUS[task.status]}</span>
          {days !== null && task.status !== "done" && days < 0 && (
            <span className="rounded-full bg-destructive/10 px-2 py-1 text-xs text-destructive">
              באיחור
            </span>
          )}
          {days !== null && task.status !== "done" && days >= 0 && days <= 7 && (
            <span className="rounded-full bg-gold/15 px-2 py-1 text-xs">קרוב</span>
          )}
        </div>
      </div>
      {canEdit && (
        <div className="mt-3 flex flex-wrap gap-2 border-t border-border pt-3">
          <select
            aria-label={`שנה מצב של ${task.title}`}
            value={task.status}
            onChange={(event) => onStatus(event.target.value as WeddingTask["status"])}
            className="rounded border border-border bg-background px-2 py-1 text-xs"
          >
            {Object.entries(STATUS).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={onEdit}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
          >
            <Pencil size={13} /> ערוך
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-1 text-xs text-destructive"
          >
            <Trash2 size={13} /> מחק
          </button>
        </div>
      )}
    </article>
  );
}

function TaskCalendar({
  month,
  setMonth,
  tasks,
  onEdit,
  canEdit,
}: {
  month: string;
  setMonth: (month: string) => void;
  tasks: WeddingTask[];
  onEdit: (task: WeddingTask) => void;
  canEdit: boolean;
}) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [year, monthNumber] = month.split("-").map(Number);
  const first = new Date(Date.UTC(year, monthNumber - 1, 1));
  const offset = first.getUTCDay();
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const days = Array.from({ length: offset + length }, (_, index) =>
    index < offset ? null : index - offset + 1,
  );
  const selectedTasks = tasksForCalendarDate(tasks, selectedDate);
  const undatedTasks = tasks.filter((task) => !task.dueDate);
  const changeMonth = (delta: number) => {
    const next = new Date(Date.UTC(year, monthNumber - 1 + delta, 1));
    setSelectedDate(null);
    setMonth(next.toISOString().slice(0, 7));
  };
  return (
    <section className="rounded-2xl border border-border bg-card p-3">
      <div className="mb-3 flex items-center justify-between">
        <button
          type="button"
          onClick={() => changeMonth(-1)}
          className="rounded border border-border px-3 py-1 text-sm"
        >
          החודש הקודם
        </button>
        <h2 className="font-semibold">
          {first.toLocaleDateString("he-IL", { month: "long", year: "numeric", timeZone: "UTC" })}
        </h2>
        <button
          type="button"
          onClick={() => changeMonth(1)}
          className="rounded border border-border px-3 py-1 text-sm"
        >
          החודש הבא
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center text-xs">
        {["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"].map((label) => (
          <div key={label} className="py-2 font-semibold">
            {label}
          </div>
        ))}
        {days.map((day, index) => {
          const iso = day ? `${month}-${String(day).padStart(2, "0")}` : null;
          const dayTasks = tasksForCalendarDate(tasks, iso);
          return (
            <div
              key={index}
              className="min-h-20 rounded border border-border/60 p-1 text-right sm:min-h-24"
            >
              {dayTasks.length ? (
                <button
                  type="button"
                  aria-label={`הצג את כל ${dayTasks.length} המשימות של ${day}/${monthNumber}/${year}`}
                  aria-expanded={selectedDate === iso}
                  onClick={() => setSelectedDate(selectedDate === iso ? null : iso)}
                  className="rounded px-1 font-semibold underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                >
                  {day}
                </button>
              ) : (
                <span className="font-semibold">{day ?? ""}</span>
              )}
              {dayTasks.slice(0, 3).map((task) => (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => onEdit(task)}
                  disabled={!canEdit}
                  title={task.title}
                  className="mt-1 block w-full truncate rounded bg-gold/15 px-1 py-0.5 text-right text-[10px] disabled:cursor-default"
                >
                  {task.status === "done" ? <CheckCircle2 size={10} className="inline" /> : null}{" "}
                  {task.title}
                </button>
              ))}
              {dayTasks.length > 3 && (
                <button
                  type="button"
                  onClick={() => setSelectedDate(iso)}
                  className="mt-1 block w-full rounded text-right text-[10px] underline"
                >
                  ועוד {dayTasks.length - 3}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {selectedDate && (
        <div
          className="mt-4 rounded-xl border border-border bg-secondary/40 p-3"
          aria-live="polite"
        >
          <h3 className="font-semibold">
            כל המשימות ל־
            {new Date(`${selectedDate}T00:00:00Z`).toLocaleDateString("he-IL", { timeZone: "UTC" })}
          </h3>
          {selectedTasks.length ? (
            <ul className="mt-2 space-y-2">
              {selectedTasks.map((task) => (
                <li
                  key={task.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card p-2 text-sm"
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {task.title} · {STATUS[task.status]}
                  </span>
                  {canEdit && (
                    <button type="button" onClick={() => onEdit(task)} className="underline">
                      ערוך
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">אין עוד משימות לתאריך זה.</p>
          )}
        </div>
      )}
      {undatedTasks.length > 0 && (
        <div className="mt-4 rounded-xl border border-border p-3">
          <h3 className="font-semibold">משימות ללא תאריך יעד ({undatedTasks.length})</h3>
          <ul className="mt-2 space-y-2">
            {undatedTasks.map((task) => (
              <li
                key={task.id}
                className="flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {task.title} · {STATUS[task.status]}
                </span>
                {canEdit && (
                  <button type="button" onClick={() => onEdit(task)} className="underline">
                    ערוך
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
