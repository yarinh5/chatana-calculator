import { useEffect, useRef, useState, type FormEvent } from "react";
import { Download, ExternalLink, FileText, Image, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { newSecureUuid } from "@/lib/secure-uuid";
import {
  DOCUMENT_CATEGORIES,
  DOCUMENT_CATEGORY_LABELS,
  filterLocalDocuments,
  validateDocumentFile,
  validateDocumentMetadata,
  type DocumentCategory,
  type LocalDocumentMetadata,
} from "@/lib/document-draft";

export type VendorOption = { id: string; name: string };
export type ExpenseOption = { id: string; name: string };
export type PaymentOption = { id: string; expenseId: string; label: string };
type DraftDocument = LocalDocumentMetadata & { id: string; fileUrl: string };

/** In-memory prototype. Nothing here calls Storage or persists document metadata. */
export function DocumentPrototype({
  eventName,
  canEdit,
  vendorOptions,
  expenseOptions,
  paymentOptions,
}: {
  eventName: string;
  canEdit: boolean;
  vendorOptions?: VendorOption[];
  expenseOptions?: ExpenseOption[];
  paymentOptions?: PaymentOption[];
}) {
  const [documents, setDocuments] = useState<DraftDocument[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<DocumentCategory | "all">("all");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState<DocumentCategory>("contract");
  const [vendorId, setVendorId] = useState("");
  const [expenseId, setExpenseId] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const urlsRef = useRef(new Set<string>());
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const urls = urlsRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const addDraft = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current || !canEdit) return;
    pendingRef.current = true;
    setAdding(true);
    setError(null);
    try {
      if (!file) throw new Error("יש לבחור קובץ לפני הוספה לטיוטה.");
      const metadata = validateDocumentMetadata(
        {
          title,
          category,
          vendorId: vendorId || null,
          expenseId: expenseId || null,
          paymentId: paymentId || null,
          note,
        },
        (vendorOptions ?? []).map((vendor) => vendor.id),
        (expenseOptions ?? []).map((expense) => expense.id),
        paymentOptions ?? [],
      );
      const format = await validateDocumentFile(file);
      if (!mountedRef.current) return;
      const mime = format === "pdf" ? "application/pdf" : `image/${format}`;
      const fileUrl = URL.createObjectURL(file.type ? file : new Blob([file], { type: mime }));
      urlsRef.current.add(fileUrl);
      setDocuments((current) => [
        {
          ...metadata,
          id: newSecureUuid(),
          fileName: file.name,
          fileSize: file.size,
          format,
          fileUrl,
        },
        ...current,
      ]);
      setFile(null);
      setTitle("");
      setCategory("contract");
      setVendorId("");
      setExpenseId("");
      setPaymentId("");
      setNote("");
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (cause) {
      if (mountedRef.current)
        setError(cause instanceof Error ? cause.message : "לא הצלחנו לבדוק את הקובץ.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setAdding(false);
    }
  };

  const removeDraft = (document: DraftDocument) => {
    if (!canEdit) return;
    URL.revokeObjectURL(document.fileUrl);
    urlsRef.current.delete(document.fileUrl);
    setDocuments((current) => current.filter((item) => item.id !== document.id));
  };

  const visibleDocuments = filterLocalDocuments(documents, {
    query: searchQuery,
    category: categoryFilter,
  });

  return (
    <div className="space-y-5" dir="rtl">
      <header>
        <h1 className="font-display text-2xl text-foreground sm:text-3xl">מסמכים וחוזים</h1>
        <p className="mt-1 text-sm text-muted-foreground">{eventName} · תצוגת טיוטה מקומית</p>
      </header>
      <div
        role="status"
        className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
      >
        <strong>טיוטה מקומית בלבד.</strong> הקבצים ופרטיהם אינם מועלים ואינם נשמרים בשרת. רענון הדף,
        יציאה ממנו או מעבר לסביבת עבודה אחרת ימחקו אותם.
      </div>
      {!canEdit && (
        <p className="rounded-xl border border-border bg-secondary p-3 text-sm text-foreground">
          סביבת העבודה במצב צפייה בלבד או שאין לך הרשאת עריכת מסמכים.
        </p>
      )}
      {canEdit && (
        <form
          onSubmit={(event) => void addDraft(event)}
          className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5"
        >
          <h2 className="text-lg font-semibold">הוספת מסמך לטיוטה</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              <span>קובץ PDF או תמונה · עד 10MB</span>
              <input
                ref={fileInputRef}
                type="file"
                disabled={adding}
                accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp"
                onChange={(event) => {
                  setFile(event.target.files?.[0] ?? null);
                  setError(null);
                }}
                className="block w-full rounded-lg border border-input bg-background p-2 text-sm"
                required
              />
            </label>
            <label className="space-y-1 text-sm">
              <span>שם המסמך</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={160}
                required
                className="block w-full rounded-lg border border-input bg-background p-2"
                placeholder="לדוגמה: חוזה עם הצלם"
              />
            </label>
            <label className="space-y-1 text-sm">
              <span>קטגוריה</span>
              <select
                value={category}
                onChange={(event) => setCategory(event.target.value as DocumentCategory)}
                className="block w-full rounded-lg border border-input bg-background p-2"
              >
                {DOCUMENT_CATEGORIES.map((item) => (
                  <option key={item} value={item}>
                    {DOCUMENT_CATEGORY_LABELS[item]}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span>
                ספק קשור {vendorOptions ? "(אופציונלי)" : "(זמין לאחר חיבור רשימת ספקים)"}
              </span>
              <select
                value={vendorId}
                onChange={(event) => setVendorId(event.target.value)}
                disabled={!vendorOptions}
                className="block w-full rounded-lg border border-input bg-background p-2 disabled:opacity-60"
              >
                <option value="">ללא ספק</option>
                {vendorOptions?.map((vendor) => (
                  <option key={vendor.id} value={vendor.id}>
                    {vendor.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span>
                הוצאה קשורה {expenseOptions ? "(אופציונלי)" : "(זמינה בהרשאת צפייה בהוצאות)"}
              </span>
              <select
                value={expenseId}
                onChange={(event) => {
                  const nextExpenseId = event.target.value;
                  setExpenseId(nextExpenseId);
                  if (
                    !paymentOptions?.some(
                      (payment) => payment.id === paymentId && payment.expenseId === nextExpenseId,
                    )
                  )
                    setPaymentId("");
                }}
                disabled={!expenseOptions}
                className="block w-full rounded-lg border border-input bg-background p-2 disabled:opacity-60"
              >
                <option value="">ללא הוצאה</option>
                {expenseOptions?.map((expense) => (
                  <option key={expense.id} value={expense.id}>
                    {expense.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              <span>
                תשלום קשור{" "}
                {paymentOptions ? "(אופציונלי)" : "(זמין ב־Premium ובהרשאת צפייה בתשלומים)"}
              </span>
              <select
                value={paymentId}
                onChange={(event) => setPaymentId(event.target.value)}
                disabled={!expenseId || !paymentOptions}
                className="block w-full rounded-lg border border-input bg-background p-2 disabled:opacity-60"
              >
                <option value="">ללא תשלום</option>
                {paymentOptions
                  ?.filter((payment) => payment.expenseId === expenseId)
                  .map((payment) => (
                    <option key={payment.id} value={payment.id}>
                      {payment.label}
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
              className="block w-full rounded-lg border border-input bg-background p-2"
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" disabled={adding}>
            <Plus size={16} /> {adding ? "בודק קובץ..." : "הוסף לטיוטה מקומית"}
          </Button>
        </form>
      )}
      <section aria-label="מסמכים בטיוטה" className="space-y-3">
        <h2 className="text-lg font-semibold">מסמכים בטיוטה ({documents.length})</h2>
        {documents.length > 0 && (
          <div className="grid gap-3 rounded-xl border border-border bg-card p-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              <span>חיפוש בטיוטה</span>
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                maxLength={100}
                placeholder="שם מסמך, קובץ או הערה"
                className="block w-full rounded-lg border border-input bg-background p-2"
              />
            </label>
            <label className="space-y-1 text-sm">
              <span>סינון לפי קטגוריה</span>
              <select
                value={categoryFilter}
                onChange={(event) =>
                  setCategoryFilter(event.target.value as DocumentCategory | "all")
                }
                className="block w-full rounded-lg border border-input bg-background p-2"
              >
                <option value="all">כל הקטגוריות</option>
                {DOCUMENT_CATEGORIES.map((item) => (
                  <option key={item} value={item}>
                    {DOCUMENT_CATEGORY_LABELS[item]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        {documents.length > 0 && (searchQuery.trim() || categoryFilter !== "all") && (
          <p className="text-xs text-muted-foreground">
            מוצגים {visibleDocuments.length} מתוך {documents.length} מסמכים בטיוטה.
          </p>
        )}
        {documents.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            אין מסמכים בטיוטה המקומית.
          </p>
        ) : visibleDocuments.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            לא נמצאו מסמכים התואמים לחיפוש או לקטגוריה שנבחרה.
          </p>
        ) : (
          visibleDocuments.map((document) => (
            <article
              key={document.id}
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center"
            >
              {document.format !== "pdf" ? (
                <img
                  src={document.fileUrl}
                  alt={`תצוגה מקדימה: ${document.title}`}
                  className="h-20 w-20 rounded-lg object-cover"
                />
              ) : (
                <div className="flex h-20 w-20 items-center justify-center rounded-lg bg-secondary">
                  <FileText aria-hidden size={30} />
                </div>
              )}
              <div className="min-w-0 flex-1 text-sm">
                <h3 className="break-words font-semibold">{document.title}</h3>
                <p className="break-all text-muted-foreground">
                  {document.fileName} · {DOCUMENT_CATEGORY_LABELS[document.category]} ·{" "}
                  {(document.fileSize / 1024 / 1024).toFixed(2)} MB
                </p>
                {document.vendorId && (
                  <p>
                    ספק:{" "}
                    {vendorOptions?.find((vendor) => vendor.id === document.vendorId)?.name ??
                      "ספק לא זמין"}
                  </p>
                )}
                {document.expenseId && (
                  <p>
                    הוצאה:{" "}
                    {expenseOptions?.find((expense) => expense.id === document.expenseId)?.name ??
                      "הוצאה לא זמינה"}
                  </p>
                )}
                {document.paymentId && (
                  <p>
                    תשלום:{" "}
                    {paymentOptions?.find((payment) => payment.id === document.paymentId)?.label ??
                      "תשלום לא זמין"}
                  </p>
                )}
                {document.note && <p className="break-words">{document.note}</p>}
                <p className="font-medium text-amber-700">לא נשמר</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline">
                  <a href={document.fileUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={16} /> פתח קובץ
                  </a>
                </Button>
                <Button asChild variant="outline">
                  <a href={document.fileUrl} download={document.fileName}>
                    <Download size={16} /> הורד
                  </a>
                </Button>
                {canEdit && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => removeDraft(document)}
                    aria-label={`הסר את ${document.title} מהטיוטה`}
                  >
                    <Trash2 size={16} /> הסר
                  </Button>
                )}
              </div>
            </article>
          ))
        )}
      </section>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Image size={14} /> תמונות מוצגות כתמונה ממוזערת. קובצי PDF נפתחים רק בלחיצה בדפדפן, ללא
        העלאה לשרת.
      </p>
    </div>
  );
}
