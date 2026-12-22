export type WeddingTask = {
  id: string;
  templateKey: string | null;
  title: string;
  dueDate: string | null;
  priority: "low" | "medium" | "high";
  status: "todo" | "in_progress" | "done";
  category: string;
  assigneeUserId: string | null;
  vendorId: string | null;
  paymentId: string | null;
};

const DAY_MS = 86_400_000;

export function parseDateISO(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.toISOString().slice(0, 10) === value ? date : null;
}

export function shiftDateISO(value: string, days: number): string {
  const date = parseDateISO(value);
  if (!date || !Number.isSafeInteger(days)) throw new Error("תאריך יעד לא תקין");
  return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysUntilDate(date: string | null, today: string): number | null {
  if (!date) return null;
  const target = parseDateISO(date);
  const current = parseDateISO(today);
  return target && current ? Math.round((target.getTime() - current.getTime()) / DAY_MS) : null;
}

/** Empty calendar cells must never match tasks with no due date. */
export function tasksForCalendarDate(
  tasks: readonly WeddingTask[],
  date: string | null,
): WeddingTask[] {
  return date ? tasks.filter((task) => task.dueDate === date) : [];
}

export type TaskTimelineMonth = {
  month: string;
  days: { date: string; tasks: WeddingTask[] }[];
};

/** A dated task belongs to one day; undated tasks remain visible in a separate section. */
export function groupTasksForTimeline(tasks: readonly WeddingTask[]): {
  months: TaskTimelineMonth[];
  undated: WeddingTask[];
} {
  const byDate = new Map<string, WeddingTask[]>();
  const undated: WeddingTask[] = [];
  for (const task of tasks) {
    if (!task.dueDate) {
      undated.push(task);
      continue;
    }
    const dayTasks = byDate.get(task.dueDate) ?? [];
    dayTasks.push(task);
    byDate.set(task.dueDate, dayTasks);
  }
  const byMonth = new Map<string, TaskTimelineMonth>();
  for (const date of [...byDate.keys()].sort()) {
    const month = date.slice(0, 7);
    const group = byMonth.get(month) ?? { month, days: [] };
    group.days.push({ date, tasks: (byDate.get(date) ?? []).sort(compareTaskTitle) });
    byMonth.set(month, group);
  }
  return {
    months: [...byMonth.values()],
    undated: undated.sort(compareTaskTitle),
  };
}

function compareTaskTitle(a: WeddingTask, b: WeddingTask): number {
  return a.title.localeCompare(b.title, "he") || a.id.localeCompare(b.id);
}

/** Compare titles without treating repeated Unicode whitespace as a different task. */
function taskTitleKey(title: string): string {
  return title.trim().replace(/\s+/gu, " ").toLocaleLowerCase("he-IL");
}

type ChecklistTemplate = { key: string; title: string; category: string; daysBefore: number };
const CHECKLIST: readonly ChecklistTemplate[] = [
  { key: "venue", title: "לבדוק ולבחור אולם", category: "מקום", daysBefore: 365 },
  { key: "vendors", title: "לתאם ספקים מרכזיים", category: "ספקים", daysBefore: 240 },
  { key: "guests", title: "להכין רשימת מוזמנים", category: "מוזמנים", daysBefore: 180 },
  { key: "invitations", title: "להכין הזמנות ואישורי הגעה", category: "מוזמנים", daysBefore: 90 },
  { key: "payments", title: "לבדוק תשלומים ויתרות לספקים", category: "תקציב", daysBefore: 30 },
  { key: "seating", title: "לגבש סידורי הושבה", category: "הושבה", daysBefore: 21 },
  { key: "final", title: "לאשר פרטים אחרונים מול הספקים", category: "ספקים", daysBefore: 7 },
];

/** Templates have deterministic keys, so repeated application never duplicates a task. */
export function checklistForWedding(
  weddingDate: string,
  existing: readonly WeddingTask[],
): WeddingTask[] {
  if (!parseDateISO(weddingDate)) throw new Error("תאריך החתונה אינו תקין");
  const existingKeys = new Set(existing.map((task) => task.templateKey).filter(Boolean));
  return CHECKLIST.filter((template) => !existingKeys.has(template.key))
    .map<WeddingTask>((template) => ({
      id: `checklist:${template.key}`,
      templateKey: template.key,
      title: template.title,
      dueDate: shiftDateISO(weddingDate, -template.daysBefore),
      priority: "medium",
      status: "todo",
      category: template.category,
      assigneeUserId: null,
      vendorId: null,
      paymentId: null,
    }))
    .filter(
      (templateTask) =>
        !existing.some(
          (task) =>
            taskTitleKey(task.title) === taskTitleKey(templateTask.title) &&
            task.dueDate === templateTask.dueDate,
        ),
    );
}

export function validateTask(task: WeddingTask, existing: readonly WeddingTask[] = []): void {
  if (!task.id || existing.some((item) => item.id === task.id))
    throw new Error("מזהה המשימה כבר קיים");
  if (!task.title.trim() || task.title.trim().length > 200)
    throw new Error("שם המשימה חייב להכיל 1–200 תווים");
  if (task.dueDate && !parseDateISO(task.dueDate)) throw new Error("תאריך היעד אינו תקין");
  if (
    existing.some(
      (item) =>
        taskTitleKey(item.title) === taskTitleKey(task.title) && item.dueDate === task.dueDate,
    )
  ) {
    throw new Error("כבר קיימת משימה עם אותו שם ותאריך יעד");
  }
}

/** Local draft links may only refer to choices visible in the current workspace. */
export function validateTaskLinks(
  task: Pick<WeddingTask, "vendorId" | "paymentId" | "assigneeUserId">,
  vendorIds: readonly string[],
  paymentIds: readonly string[],
  assigneeUserIds: readonly string[] = [],
): void {
  if (task.assigneeUserId && !assigneeUserIds.includes(task.assigneeUserId)) {
    throw new Error("האחראי/ת שנבחרו אינם זמינים בסביבת העבודה הנוכחית");
  }
  if (task.vendorId && !vendorIds.includes(task.vendorId)) {
    throw new Error("הספק שנבחר אינו זמין בסביבת העבודה הנוכחית");
  }
  if (task.paymentId && !paymentIds.includes(task.paymentId)) {
    throw new Error("התשלום שנבחר אינו זמין בסביבת העבודה הנוכחית");
  }
}

/** Validate a draft against the latest task list before publishing a new list. */
export function saveTaskDraft(
  current: readonly WeddingTask[],
  next: WeddingTask,
  editingId: string | null,
  vendorIds: readonly string[],
  paymentIds: readonly string[],
  assigneeUserIds: readonly string[],
): WeddingTask[] {
  if (editingId && !current.some((task) => task.id === editingId)) {
    throw new Error("המשימה לעריכה כבר אינה קיימת בטיוטה");
  }
  validateTask(
    next,
    current.filter((task) => task.id !== editingId),
  );
  validateTaskLinks(next, vendorIds, paymentIds, assigneeUserIds);
  return editingId
    ? current.map((task) => (task.id === editingId ? next : task))
    : [...current, next];
}

export function summarizeTasks(
  tasks: readonly Pick<WeddingTask, "status" | "dueDate">[],
  today: string,
) {
  if (!parseDateISO(today)) throw new Error("תאריך היום אינו תקין");
  const open = tasks.filter((task) => task.status !== "done");
  return {
    total: tasks.length,
    open: open.length,
    done: tasks.length - open.length,
    overdue: open.filter((task) => {
      const days = daysUntilDate(task.dueDate, today);
      return days !== null && days < 0;
    }).length,
    dueSoon: open.filter((task) => {
      const days = daysUntilDate(task.dueDate, today);
      return days !== null && days >= 0 && days <= 7;
    }).length,
  };
}
