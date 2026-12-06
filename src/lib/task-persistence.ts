import { parseDateISO, type WeddingTask } from "./task-domain.ts";

export type StoredWeddingTask = WeddingTask & { version: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("נתוני המשימות שחזרו מהשרת אינם תקינים.");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("נתוני המשימות שחזרו מהשרת אינם תקינים.");
  return value;
}

function uuid(value: unknown): string {
  const result = text(value);
  if (!UUID.test(result)) throw new Error("נתוני המשימות שחזרו מהשרת אינם תקינים.");
  return result;
}

function nullableUuid(value: unknown): string | null {
  return value == null ? null : uuid(value);
}

function nullableText(value: unknown): string | null {
  return value == null ? null : text(value);
}

function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("גרסת המשימה שחזרה מהשרת אינה תקינה.");
  }
  return value as number;
}

export function parseWorkspaceTasks(value: unknown, eventId: string): StoredWeddingTask[] {
  if (!Array.isArray(value)) throw new Error("לא הצלחנו לקרוא את רשימת המשימות.");
  const rows = value.map((value) => {
    const row = record(value);
    if (row.event_id !== eventId) throw new Error("התקבלו משימות של אירוע אחר.");
    const priority = text(row.priority);
    const status = text(row.status);
    const dueDate = nullableText(row.due_date);
    const title = text(row.title);
    const category = text(row.category);
    if (
      !["low", "medium", "high"].includes(priority) ||
      !["todo", "in_progress", "done"].includes(status) ||
      (dueDate !== null && !parseDateISO(dueDate)) ||
      !title.trim() ||
      title.trim().length > 200 ||
      !category.trim() ||
      category.trim().length > 80
    ) {
      throw new Error("נתוני המשימות שחזרו מהשרת אינם תקינים.");
    }
    return {
      id: uuid(row.id),
      templateKey: nullableText(row.template_key),
      title,
      dueDate,
      priority: priority as WeddingTask["priority"],
      status: status as WeddingTask["status"],
      category,
      assigneeUserId: nullableUuid(row.assignee_user_id),
      vendorId: nullableUuid(row.vendor_id),
      paymentId: nullableUuid(row.payment_id),
      version: version(row.version),
    };
  });
  if (new Set(rows.map((task) => task.id)).size !== rows.length) {
    throw new Error("רשימת המשימות כוללת מזהים כפולים.");
  }
  return rows;
}

export function appendTaskPage(
  current: readonly StoredWeddingTask[],
  page: readonly StoredWeddingTask[],
  total: number,
): StoredWeddingTask[] {
  if (!Number.isSafeInteger(total) || total < 0 || current.length + page.length > total) {
    throw new Error("ספירת המשימות שחזרה מהשרת אינה עקבית.");
  }
  const all = [...current, ...page];
  if (
    new Set(all.map((task) => task.id)).size !== all.length ||
    all.some((task, index) => index > 0 && all[index - 1].id >= task.id)
  ) {
    throw new Error("סדר המשימות שחזר מהשרת אינו עקבי.");
  }
  return all;
}

export function parseTaskMutation(value: unknown, expectedId: string): number {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error("שמירת המשימה לא אומתה מול השרת.");
  }
  const row = record(value[0]);
  if (uuid(row.id) !== expectedId) throw new Error("מזהה המשימה שחזר מהשרת אינו תואם.");
  return version(row.version);
}

/** Compare only fields visible to the caller. Masked links are never inferred. */
export function taskMatchesReadback(
  requested: WeddingTask,
  stored: StoredWeddingTask,
  canViewVendor: boolean,
  canViewPayment: boolean,
): boolean {
  return (
    requested.id === stored.id &&
    requested.templateKey === stored.templateKey &&
    requested.title === stored.title &&
    requested.dueDate === stored.dueDate &&
    requested.priority === stored.priority &&
    requested.status === stored.status &&
    requested.category === stored.category &&
    requested.assigneeUserId === stored.assigneeUserId &&
    (!canViewVendor || requested.vendorId === stored.vendorId) &&
    (!canViewPayment || requested.paymentId === stored.paymentId)
  );
}
