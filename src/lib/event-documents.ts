import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows, checkEventRows, type OverviewPage } from "@/lib/dashboard-overview";
import type { DocumentCategory } from "@/lib/document-draft";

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

// These RPCs are introduced by the Phase 10 migration. Generated Supabase
// types remain untouched until the migration is applied and types regenerated.
async function documentRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const client = supabase as unknown as {
    rpc: (
      rpcName: string,
      parameters: Record<string, unknown>,
    ) => Promise<{ data: T | null; error: { message: string } | null }>;
  };
  const { data, error } = await client.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export async function listEventDocuments(eventId: string): Promise<EventDocument[]> {
  const client = supabase as unknown as {
    rpc: (
      name: string,
      args: Record<string, unknown>,
      options: { count: "exact" },
    ) => {
      order: (
        column: string,
        options: { ascending: boolean },
      ) => { range: (from: number, to: number) => PromiseLike<OverviewPage<EventDocument>> };
    };
  };
  const rows = await allOverviewRows<EventDocument>((from, to) =>
    client
      .rpc("list_event_documents", { _event_id: eventId }, { count: "exact" })
      .order("id", { ascending: true })
      .range(from, to),
  );
  checkEventRows(eventId, rows);
  return rows;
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
  const reserved = await documentRpc<{ object_path: string; state: string }[]>(
    "begin_event_document_upload",
    {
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
    },
  );
  const path = reserved[0]?.object_path;
  // The reservation RPC verifies the creator, event and every metadata field on replay.
  if (!path || path !== eventId + "/" + id) throw new Error("לא ניתן להתחיל העלאת מסמך.");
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
  const { error } = await supabase.storage.from(DOCUMENT_BUCKET).upload(path, file, {
    contentType: mimeType,
    upsert: false,
  });
  if (error) throw error;
  // Once Storage accepted the blob, finish metadata even if navigation occurs.
  // This prevents an abandoned pending blob and never updates a stale UI.
  const done = await finalizeEventDocument(eventId, id);
  if (!done) throw new Error("המסמך הועלה אך שמירת הפרטים לא הושלמה. נסו לרענן.");
}

export function finalizeEventDocument(eventId: string, id: string): Promise<boolean> {
  return documentRpc<boolean>("finalize_event_document_upload", {
    _event_id: eventId,
    _document_id: id,
  });
}

export async function deleteEventDocument(eventId: string, id: string): Promise<void> {
  const rows = await documentRpc<{ object_path: string }[]>("begin_event_document_delete", {
    _event_id: eventId,
    _document_id: id,
  });
  if (!rows[0]?.object_path) throw new Error("המסמך לא נמצא.");
  const { error } = await supabase.storage.from(DOCUMENT_BUCKET).remove([rows[0].object_path]);
  if (error) throw error;
  const done = await documentRpc<boolean>("finalize_event_document_delete", {
    _event_id: eventId,
    _document_id: id,
  });
  if (!done) throw new Error("מחיקת הקובץ עדיין בתהליך. אפשר לנסות שוב.");
}

export async function downloadEventDocument(
  document: EventDocument,
  signal: AbortSignal,
): Promise<Blob> {
  const { data, error } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .download(document.object_path, {}, { signal, cache: "no-store" });
  if (error || !data) throw error ?? new Error("לא ניתן לפתוח את הקובץ.");
  return data;
}
