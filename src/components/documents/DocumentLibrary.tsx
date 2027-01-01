import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Download, ExternalLink, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DOCUMENT_CATEGORIES,
  DOCUMENT_CATEGORY_LABELS,
  validateDocumentFile,
  validateDocumentMetadata,
  type DocumentCategory,
} from "@/lib/document-draft";
import {
  deleteEventDocument,
  downloadEventDocument,
  finalizeEventDocument,
  listEventDocuments,
  uploadEventDocument,
  type EventDocument,
} from "@/lib/event-documents";
import { newSecureUuid } from "@/lib/secure-uuid";
import { vendorContracts } from "@/lib/document-requirements";
import type { ExpenseOption, PaymentOption, VendorOption } from "./DocumentPrototype";

type DocumentVendorOption = VendorOption & { status: string };

const MIME = {
  pdf: "application/pdf",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
} as const;

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function uploadError(cause: unknown, canEdit: boolean) {
  if (cause instanceof Error && cause.message === "DOCUMENT_FILE_MISMATCH")
    return (
      "גודל הקובץ או סוגו אינם תואמים לפרטי המסמך. " +
      (canEdit ? "מחקו את ההעלאה שלא הושלמה ובחרו את הקובץ מחדש." : "המסמך נשאר בהמתנה.")
    );
  return "לא קיבלנו אישור שהמסמך נשמר. אפשר לרענן את הרשימה ולבדוק אם ההעלאה הושלמה.";
}

export function DocumentLibrary({
  eventId,
  eventName,
  canEdit,
  canFinalize,
  vendorOptions,
  expenseOptions,
  paymentOptions,
}: {
  eventId: string;
  eventName: string;
  canEdit: boolean;
  canFinalize: boolean;
  vendorOptions?: DocumentVendorOption[];
  expenseOptions?: ExpenseOption[];
  paymentOptions?: PaymentOption[];
}) {
  const [documents, setDocuments] = useState<EventDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState<DocumentCategory>("contract");
  const [vendorId, setVendorId] = useState("");
  const [expenseId, setExpenseId] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DocumentCategory | "all">("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    url: string;
    title: string;
    mime: string;
    fileName: string;
  } | null>(null);
  const mounted = useRef(true);
  const operationPending = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const previewUrl = useRef<string | null>(null);

  const latestRead = useRef(0);
  const previewRequest = useRef<{ id: string; controller: AbortController } | null>(null);
  const downloads = useRef(new Map<string, AbortController>());
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(() => new Set());
  const pendingUpload = useRef<{
    id: string;
    file: File;
    draft: string;
    deleteRequested?: boolean;
  } | null>(null);
  const draft = JSON.stringify([
    title.trim(),
    category,
    vendorId,
    expenseId,
    paymentId,
    note.trim(),
  ]);
  // A refresh may finish while the user is editing a different draft.
  const currentDraft = useRef({ file, draft });
  useLayoutEffect(() => {
    currentDraft.current = { file, draft };
  }, [file, draft]);
  const sameDraft = (pending: typeof pendingUpload.current) =>
    !!pending &&
    pending.file === currentDraft.current.file &&
    pending.draft === currentDraft.current.draft;

  const clearDraft = () => {
    pendingUpload.current = null;
    setFile(null);
    setTitle("");
    setCategory("contract");
    setVendorId("");
    setExpenseId("");
    setPaymentId("");
    setNote("");
    if (fileInput.current) fileInput.current.value = "";
  };
  const closePreview = () => {
    previewRequest.current?.controller.abort();
    previewRequest.current = null;
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setPreview(null);
  };
  const cancelFileReads = (id: string) => {
    if (previewRequest.current?.id === id) closePreview();
    const download = downloads.current.get(id);
    if (download) {
      download.abort();
      downloads.current.delete(id);
      setDownloading(new Set(downloads.current.keys()));
    }
  };

  const refresh = async () => {
    const request = ++latestRead.current;
    const current = () => mounted.current && request === latestRead.current;
    try {
      const rows = await listEventDocuments(eventId);
      if (current()) {
        setDocuments(rows);
        setError(null);
        // Storage paths are single-use. Release a draft's reservation after an explicit
        // removal is confirmed, including a later refresh following a lost delete reply.
        const pending = pendingUpload.current;
        if (pending?.deleteRequested && !rows.some((row) => row.id === pending.id))
          pendingUpload.current = null;
        else if (
          pending &&
          !pending.deleteRequested &&
          sameDraft(pending) &&
          rows.some((row) => row.id === pending.id && row.state === "ready")
        )
          clearDraft();
        // A previously authorized Storage response can still arrive after another editor deletes the file.
        const reading = new Set(downloads.current.keys());
        if (previewRequest.current) reading.add(previewRequest.current.id);
        for (const id of reading) {
          if (!rows.some((row) => row.id === id && row.state === "ready")) cancelFileReads(id);
        }
        return rows;
      }
    } catch {
      if (current()) setError("לא הצלחנו לטעון מסמכים. נסו לרענן את הרשימה.");
    } finally {
      if (current()) setLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    const pendingDownloads = downloads.current;
    void refresh();
    return () => {
      mounted.current = false;
      for (const download of pendingDownloads.values()) download.abort();
      pendingDownloads.clear();
      previewRequest.current?.controller.abort();
      previewRequest.current = null;
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
    // The page remounts on user, event or document permission changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId]);

  const upload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (operationPending.current || !canEdit) return;
    operationPending.current = true;
    setBusyId("upload");
    setError(null);
    try {
      if (!file) throw new Error("יש לבחור קובץ.");
      const metadata = validateDocumentMetadata(
        {
          title,
          category,
          vendorId: vendorId || null,
          expenseId: expenseId || null,
          paymentId: paymentId || null,
          note,
        },
        (vendorOptions ?? []).map((row) => row.id),
        (expenseOptions ?? []).map((row) => row.id),
        paymentOptions ?? [],
      );
      const format = await validateDocumentFile(file);
      if (!mounted.current) return;
      const pending = pendingUpload.current;
      const retry = sameDraft(pending);
      const id = retry && pending ? pending.id : newSecureUuid();
      pendingUpload.current = { id, file, draft };
      await uploadEventDocument(
        eventId,
        { id, retry },
        file,
        MIME[format],
        metadata,
        () => mounted.current,
      );
      if (!mounted.current) return;
      clearDraft();
      await refresh();
    } catch (cause) {
      if (!mounted.current) return;
      const pending = pendingUpload.current;
      if (!pending || !sameDraft(pending)) {
        setError(errorMessage(cause, "לא הצלחנו להעלות את המסמך."));
        return;
      }
      const rows = await refresh();
      if (!mounted.current) return;
      if (!rows?.some((row) => row.id === pending.id && row.state === "ready"))
        setError(uploadError(cause, canEdit));
    } finally {
      operationPending.current = false;
      if (mounted.current) setBusyId(null);
    }
  };

  const remove = async (document: EventDocument) => {
    if (operationPending.current || !canEdit || !window.confirm(`למחוק את ${document.title}?`))
      return;
    operationPending.current = true;
    cancelFileReads(document.id);
    setBusyId(document.id);
    setError(null);
    if (pendingUpload.current?.id === document.id) pendingUpload.current.deleteRequested = true;
    try {
      await deleteEventDocument(eventId, document.id);
      if (pendingUpload.current?.id === document.id) pendingUpload.current = null;
      if (mounted.current) await refresh();
    } catch {
      if (mounted.current) {
        const rows = await refresh();
        if (mounted.current && (!rows || rows.some((row) => row.id === document.id)))
          setError("לא הצלחנו לאמת את מחיקת המסמך. נסו לרענן את הרשימה.");
      }
    } finally {
      operationPending.current = false;
      if (mounted.current) setBusyId(null);
    }
  };

  const finishPending = async (document: EventDocument) => {
    if (operationPending.current || !canFinalize || !document.can_finalize) return;
    operationPending.current = true;
    setBusyId(document.id);
    setError(null);
    try {
      const done = await finalizeEventDocument(eventId, document.id);
      if (!mounted.current) return;
      if (!done) {
        setError("לא נמצא קובץ להשלמת ההעלאה. אפשר לנסות לשמור שוב את הטופס או למחוק את הרשומה.");
        return;
      }
      if (pendingUpload.current?.id === document.id && sameDraft(pendingUpload.current))
        clearDraft();
      await refresh();
    } catch (cause) {
      if (!mounted.current) return;
      const rows = await refresh();
      if (mounted.current && !rows?.some((row) => row.id === document.id && row.state === "ready"))
        setError(uploadError(cause, canEdit));
    } finally {
      operationPending.current = false;
      if (mounted.current) setBusyId(null);
    }
  };

  const openFile = async (document: EventDocument, asDownload: boolean) => {
    const { id } = document;
    if (
      busyId === id ||
      (asDownload ? downloads.current.has(id) : previewRequest.current?.id === id)
    )
      return;
    setError(null);
    const controller = new AbortController();
    if (asDownload) {
      downloads.current.set(id, controller);
      setDownloading(new Set(downloads.current.keys()));
    } else {
      previewRequest.current?.controller.abort();
      previewRequest.current = { id, controller };
    }
    const current = () => mounted.current && !controller.signal.aborted;
    try {
      const blob = await downloadEventDocument(document, controller.signal);
      if (!current()) return;
      const url = URL.createObjectURL(blob);
      if (asDownload) {
        const anchor = window.document.createElement("a");
        anchor.href = url;
        anchor.download = document.file_name;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } else {
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        previewUrl.current = url;
        setPreview({
          url,
          title: document.title,
          mime: document.mime_type,
          fileName: document.file_name,
        });
      }
    } catch {
      if (!current()) return;
      if (!asDownload) previewRequest.current = null;
      setError("לא ניתן לפתוח את הקובץ. נסו לרענן את הרשימה.");
    } finally {
      if (asDownload && downloads.current.get(id) === controller) {
        downloads.current.delete(id);
        setDownloading(new Set(downloads.current.keys()));
      }
    }
  };

  const missingVendor = !!vendorId && !vendorOptions?.some((row) => row.id === vendorId);
  const missingExpense = !!expenseId && !expenseOptions?.some((row) => row.id === expenseId);
  const missingPayment =
    !!paymentId &&
    !paymentOptions?.some((row) => row.id === paymentId && row.expenseId === expenseId);
  const missingLink = missingVendor || missingExpense || missingPayment;
  const visible = documents.filter((row) => {
    if (filter !== "all" && row.category !== filter) return false;
    const needle = query.trim().toLocaleLowerCase("he-IL");
    return (
      !needle ||
      [row.title, row.file_name, row.note ?? ""].some((part) =>
        part.toLocaleLowerCase("he-IL").includes(needle),
      )
    );
  });
  const { missing: bookedWithoutContract } = vendorContracts(vendorOptions ?? [], documents);

  return (
    <div className="space-y-5" dir="rtl">
      <header>
        <h1 className="font-display text-2xl sm:text-3xl">מסמכים וחוזים</h1>
        <p className="text-sm text-muted-foreground">{eventName} · קבצים פרטיים שנשמרים באירוע</p>
      </header>
      {!loading && !error && bookedWithoutContract.length > 0 && (
        <div
          role="status"
          className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
        >
          <strong>
            {bookedWithoutContract.length === 1
              ? "ספק אחד נסגר ללא חוזה מקושר"
              : `${bookedWithoutContract.length} ספקים נסגרו ללא חוזה מקושר`}
          </strong>
          {" · "}
          {bookedWithoutContract.map((vendor) => vendor.name).join(", ")}
        </div>
      )}
      {!canEdit && (
        <p className="rounded-xl border p-3 text-sm">
          סביבת העבודה במצב צפייה בלבד או שאין לך הרשאת עריכת מסמכים.
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-destructive p-3 text-sm text-destructive"
        >
          {error}
          <Button variant="outline" className="mr-3" onClick={() => void refresh()}>
            נסה שוב
          </Button>
        </div>
      )}
      {canFinalize && (
        <form hidden={!canEdit} onSubmit={(event) => void upload(event)}>
          <fieldset
            disabled={!canEdit || busyId !== null}
            className="min-w-0 space-y-4 rounded-2xl border bg-card p-4 sm:p-5"
          >
            <h2 className="text-lg font-semibold">העלאת מסמך</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="space-y-1 text-sm">
                <span>PDF או תמונה · עד 10MB</span>
                <input
                  ref={fileInput}
                  type="file"
                  required
                  disabled={busyId !== null}
                  accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp"
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                  className="block w-full rounded-lg border bg-background p-2"
                />
              </label>
              <label className="space-y-1 text-sm">
                <span>שם המסמך</span>
                <input
                  required
                  maxLength={160}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className="block w-full rounded-lg border bg-background p-2"
                />
              </label>
              <label className="space-y-1 text-sm">
                <span>קטגוריה</span>
                <select
                  value={category}
                  onChange={(event) => setCategory(event.target.value as DocumentCategory)}
                  className="block w-full rounded-lg border bg-background p-2"
                >
                  {DOCUMENT_CATEGORIES.map((item) => (
                    <option key={item} value={item}>
                      {DOCUMENT_CATEGORY_LABELS[item]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-sm">
                <span>ספק קשור (אופציונלי)</span>
                <select
                  value={vendorId}
                  onChange={(event) => setVendorId(event.target.value)}
                  disabled={!vendorOptions}
                  className="block w-full rounded-lg border bg-background p-2"
                >
                  <option value="">ללא ספק</option>
                  {vendorOptions?.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-sm">
                <span>הוצאה קשורה (אופציונלי)</span>
                <select
                  value={expenseId}
                  onChange={(event) => {
                    setExpenseId(event.target.value);
                    setPaymentId("");
                  }}
                  disabled={!expenseOptions}
                  className="block w-full rounded-lg border bg-background p-2"
                >
                  <option value="">ללא הוצאה</option>
                  {expenseOptions?.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-sm">
                <span>תשלום קשור (Premium)</span>
                <select
                  value={paymentId}
                  onChange={(event) => setPaymentId(event.target.value)}
                  disabled={!expenseId || !paymentOptions}
                  className="block w-full rounded-lg border bg-background p-2"
                >
                  <option value="">ללא תשלום</option>
                  {paymentOptions
                    ?.filter((row) => row.expenseId === expenseId)
                    .map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.label}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            <label className="block space-y-1 text-sm">
              <span>הערה (אופציונלית)</span>
              <textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                maxLength={2000}
                rows={2}
                className="block w-full rounded-lg border bg-background p-2"
              />
            </label>
            {missingLink && (
              <div role="alert" className="space-y-2 rounded-xl border p-3 text-sm">
                <p>
                  חלק מהשיוכים שבחרתם אינם זמינים כעת. אפשר להמתין לטעינה או להסיר אותם לפני השמירה.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (missingVendor) setVendorId("");
                    if (missingExpense) setExpenseId("");
                    if (missingExpense || missingPayment) setPaymentId("");
                  }}
                >
                  הסרת שיוכים לא זמינים
                </Button>
              </div>
            )}
            <Button type="submit" disabled={busyId !== null || missingLink}>
              <Plus size={16} /> {busyId === "upload" ? "מעלה..." : "שמור מסמך"}
            </Button>
          </fieldset>
        </form>
      )}
      <section aria-label="מסמכי האירוע" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">מסמכים ({documents.length})</h2>
          <Button variant="outline" onClick={() => void refresh()}>
            רענן
          </Button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <input
            type="search"
            aria-label="חיפוש מסמכים"
            placeholder="חיפוש לפי שם או הערה"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="rounded-lg border bg-background p-2"
          />
          <select
            aria-label="סינון קטגוריה"
            value={filter}
            onChange={(event) => setFilter(event.target.value as DocumentCategory | "all")}
            className="rounded-lg border bg-background p-2"
          >
            <option value="all">כל הקטגוריות</option>
            {DOCUMENT_CATEGORIES.map((item) => (
              <option key={item} value={item}>
                {DOCUMENT_CATEGORY_LABELS[item]}
              </option>
            ))}
          </select>
        </div>
        {loading ? (
          <p role="status">טוענים מסמכים...</p>
        ) : error && documents.length === 0 ? null : visible.length === 0 ? (
          <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
            אין מסמכים להצגה.
          </p>
        ) : (
          visible.map((row) => (
            <article
              key={row.id}
              className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center"
            >
              <div className="min-w-0 flex-1">
                <h3 className="break-words font-semibold">{row.title}</h3>
                <p className="break-all text-sm text-muted-foreground">
                  {row.file_name} · {DOCUMENT_CATEGORY_LABELS[row.category]} ·{" "}
                  {(row.file_size / 1048576).toFixed(2)} MB
                </p>
                {row.note && <p className="break-words text-sm">{row.note}</p>}
                {row.state !== "ready" && (
                  <p className="text-sm text-amber-700">
                    {row.state === "pending"
                      ? "ההעלאה לא הושלמה. נסו להשלים אותה, או מחקו והעלו שוב."
                      : "המחיקה לא הושלמה. אפשר לנסות שוב."}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {row.state === "pending" && canFinalize && row.can_finalize && (
                  <Button
                    variant="outline"
                    disabled={busyId !== null}
                    onClick={() => void finishPending(row)}
                  >
                    {busyId === row.id ? "משלים..." : "השלם העלאה"}
                  </Button>
                )}
                {row.state === "ready" && (
                  <>
                    <Button
                      variant="outline"
                      disabled={busyId === row.id}
                      onClick={() => void openFile(row, false)}
                    >
                      <ExternalLink size={16} /> הצג
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busyId === row.id || downloading.has(row.id)}
                      onClick={() => void openFile(row, true)}
                    >
                      <Download size={16} /> {downloading.has(row.id) ? "מוריד…" : "הורד"}
                    </Button>
                  </>
                )}
                {canEdit && (
                  <Button
                    variant="outline"
                    disabled={busyId !== null}
                    onClick={() => void remove(row)}
                  >
                    <Trash2 size={16} /> {busyId === row.id ? "מוחק..." : "מחק"}
                  </Button>
                )}
              </div>
            </article>
          ))
        )}
      </section>
      {preview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`תצוגת ${preview.title}`}
          className="fixed inset-0 z-50 flex flex-col bg-background p-4"
        >
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="truncate font-semibold">{preview.title}</h2>
            <Button variant="outline" onClick={closePreview}>
              סגור
            </Button>
          </div>
          {preview.mime === "application/pdf" && (
            <p className="mb-3 text-sm text-muted-foreground">
              תצוגת PDF תלויה בדפדפן. אם הקובץ אינו מוצג, אפשר{" "}
              <a className="underline" href={preview.url} download={preview.fileName}>
                להוריד אותו
              </a>
              .
            </p>
          )}
          {preview.mime === "application/pdf" ? (
            <iframe
              title={preview.title}
              src={preview.url}
              className="min-h-0 flex-1 rounded-lg border"
            />
          ) : (
            <img src={preview.url} alt={preview.title} className="min-h-0 flex-1 object-contain" />
          )}
        </div>
      )}
    </div>
  );
}
