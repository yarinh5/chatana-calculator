import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { withRequestDeadline } from "@/lib/request-deadline";
import { allOverviewRows, checkEventRows } from "@/lib/dashboard-overview";
import { DOCUMENT_CATEGORIES, type DocumentCategory } from "@/lib/document-draft";

export const DOCUMENT_BUCKET = "wedding-documents";

export type EventDocument = {
  id: string;
  event_id: string;
  vendor_id: string | null;
  expense_id: string | null;
  payment_id: string | null;
  title: string;
  category: DocumentCategory;
  note: string | null;
  file_name: string;
  file_size: number;
  mime_type: string;
  object_path: string;
  state: "pending" | "ready" | "deleting";
  created_at: string;
  can_finalize: boolean;
};

const FILE_TRANSFER_MS = 120_000;

async function documentRpc<T>(
  request: (
    signal: AbortSignal,
  ) => PromiseLike<{ data: T | null; error: { message: string } | null }>,
): Promise<T> {
  const { data, error } = await withRequestDeadline(request);
  if (error) throw new Error(error.message);
  if (data === null) throw new Error("לא התקבלה תשובה מהשרת.");
  return data;
}

export async function listEventDocuments(eventId: string): Promise<EventDocument[]> {
  const rows = await allOverviewRows<
    Database["public"]["Functions"]["list_event_documents"]["Returns"][number]
  >((from, to) =>
    withRequestDeadline((signal) =>
      supabase
        .rpc("list_event_documents", { _event_id: eventId }, { count: "exact" })
        .order("id", { ascending: true })
        .range(from, to)
        .abortSignal(signal),
    ),
  );
  checkEventRows(eventId, rows);
  return rows.map((row): EventDocument => {
    const { state } = row;
    const category = DOCUMENT_CATEGORIES.find((value) => value === row.category);
    if (
      !category ||
      (state !== "pending" && state !== "ready" && state !== "deleting") ||
      row.object_path !== eventId + "/" + row.id
    )
      throw new Error("פרטי המסמך אינם תקינים.");
    return { ...row, category, state };
  });
}

export async function uploadEventDocument(
  eventId: string,
  attempt: { id: string; retry: boolean },
  file: File,
  mimeType: string,
  metadata: {
    title: string;
    category: DocumentCategory;
    note: string | null;
    vendorId: string | null;
    expenseId: string | null;
    paymentId: string | null;
  },
  shouldContinue: () => boolean,
): Promise<void> {
  const { id, retry } = attempt;
  // Supabase generates non-null strings for RPC arguments even for optional SQL links.
  const args = {
    _event_id: eventId,
    _document_id: id,
    _title: metadata.title,
    _category: metadata.category,
    _note: metadata.note,
    _file_name: file.name,
    _file_size: file.size,
    _mime_type: mimeType,
    _vendor_id: metadata.vendorId,
    _expense_id: metadata.expenseId,
    _payment_id: metadata.paymentId,
  } as Database["public"]["Functions"]["begin_event_document_upload"]["Args"];
  const reserved = await documentRpc((signal) =>
    supabase.rpc("begin_event_document_upload", args).abortSignal(signal),
  );
  const path = reserved[0]?.object_path;
  // The reservation RPC verifies the creator, event and every metadata field on replay.
  if (reserved.length !== 1 || reserved[0]?.id !== id || path !== eventId + "/" + id)
    throw new Error("לא ניתן להתחיל העלאת מסמך.");
  if (retry && reserved[0].state === "ready") return;
  if (reserved[0].state !== "pending") throw new Error("לא ניתן להתחיל העלאת מסמך.");
  if (retry) {
    // An earlier upload may have reached Storage even if the browser lost its response.
    if (!shouldContinue()) return;
    const alreadyUploaded = await finalizeEventDocument(eventId, id);
    if (alreadyUploaded || !shouldContinue()) return;
  }
  if (!shouldContinue()) {
    // Navigation happened before the Storage request began. Best effort
    // cleanup of the reservation; the private outbox covers a later event delete.
    try {
      await deleteEventDocument(eventId, id);
    } catch {
      // A pending row remains visible to the original creator on return.
    }
    return;
  }
  // The SDK cannot cancel an upload. A timeout leaves this path reserved for verification.
  const { error } = await withRequestDeadline(
    () =>
      supabase.storage.from(DOCUMENT_BUCKET).upload(path, file, {
        contentType: mimeType,
        upsert: false,
      }),
    undefined,
    FILE_TRANSFER_MS,
  );
  if (error) throw error;
  // Once Storage accepted the blob, finish metadata even if navigation occurs.
  // This prevents an abandoned pending blob and never updates a stale UI.
  const done = await finalizeEventDocument(eventId, id);
  if (!done) throw new Error("המסמך הועלה אך שמירת הפרטים לא הושלמה. נסו לרענן.");
}

export function finalizeEventDocument(eventId: string, id: string): Promise<boolean> {
  return documentRpc((signal) =>
    supabase
      .rpc("finalize_event_document_upload", {
        _event_id: eventId,
        _document_id: id,
      })
      .abortSignal(signal),
  );
}

export async function deleteEventDocument(eventId: string, id: string): Promise<void> {
  const args = { _event_id: eventId, _document_id: id };
  const rows = await documentRpc((signal) =>
    supabase.rpc("begin_event_document_delete", args).abortSignal(signal),
  );
  if (rows.length !== 1 || rows[0]?.id !== id || rows[0].object_path !== eventId + "/" + id)
    throw new Error("המסמך לא נמצא.");
  const { error } = await withRequestDeadline(() =>
    supabase.storage.from(DOCUMENT_BUCKET).remove([rows[0].object_path]),
  );
  if (error) throw error;
  const done = await documentRpc((signal) =>
    supabase.rpc("finalize_event_document_delete", args).abortSignal(signal),
  );
  if (done !== true) throw new Error("מחיקת הקובץ עדיין בתהליך. אפשר לנסות שוב.");
}

export async function downloadEventDocument(
  document: EventDocument,
  signal: AbortSignal,
): Promise<Blob> {
  const { data, error } = await withRequestDeadline(
    (transfer) =>
      supabase.storage
        .from(DOCUMENT_BUCKET)
        .download(document.object_path, {}, { signal: transfer, cache: "no-store" }),
    signal,
    FILE_TRANSFER_MS,
  );
  if (error || !data) throw error ?? new Error("לא ניתן לפתוח את הקובץ.");
  return data;
}
