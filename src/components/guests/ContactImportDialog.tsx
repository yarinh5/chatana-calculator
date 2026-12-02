import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, Check, Loader2, RotateCcw, Upload, X } from "lucide-react";
import { type Guest, type GuestSide, type NewGuest } from "@/hooks/useGuests";
import { SIDES } from "@/lib/guest-domain";
import {
  assignCategoryToPendingInvites,
  buildInvitedContactDraft,
  classifyContactSwipe,
  fromPickedContacts,
  getPendingInvitedContactIndexes,
  getContactReviewWindow,
  normalizeDraftCategoryName,
  normalizePhone,
  parseContactCsv,
  parseVCardContacts,
  prepareContactPreview,
  rewindContactDecision,
  summarizeContactDecisions,
  summarizeInvitedByCategory,
  type ContactDecision,
  type ContactDecisionHistoryEntry,
  type ContactPreview,
  type ContactPreviewStatus,
  type PickedContact,
  type RawContact,
} from "@/lib/contact-import";
import { readContactSpreadsheet } from "@/lib/excel-files";

type DraftCategory = { id: string; name: string; color: string };
type CardTransition = ContactDecision | "undo";

const CARD_VARIANTS = {
  enter: (choice: CardTransition) => ({
    opacity: 0,
    x: choice === "invite" ? -26 : choice === "decline" ? 26 : 0,
    y: choice === "maybe" ? 16 : choice === "skip" ? -16 : 0,
    rotate: choice === "invite" ? -2 : choice === "decline" ? 2 : 0,
  }),
  center: { opacity: 1, x: 0, y: 0, rotate: 0 },
  exit: (choice: CardTransition) => ({
    opacity: 0,
    x: choice === "invite" ? 140 : choice === "decline" ? -140 : 0,
    y: choice === "maybe" ? -90 : choice === "skip" ? 90 : 0,
    rotate: choice === "invite" ? 7 : choice === "decline" ? -7 : 0,
  }),
};

const REDUCED_CARD_VARIANTS = {
  enter: { opacity: 1 },
  center: { opacity: 1 },
  exit: { opacity: 1 },
};

type ContactImportDialogProps = {
  scopeId: string;
  existingGuests: Guest[];
  readOnly: boolean;
  onAdd: (guest: NewGuest) => Promise<boolean>;
  onClose: () => void;
};

const STATUS_LABEL: Record<ContactPreviewStatus, string> = {
  ready: "מוכן לבחירה",
  duplicate_import: "כבר מופיע בקובץ",
  existing_guest: "כבר ברשימת המוזמנים",
  missing_name: "חסר שם",
  missing_phone: "חסר מספר טלפון",
  invalid_phone: "מספר טלפון לא תקין",
};

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const REVIEW_PAGE_SIZE = 50;
const DECISION_LABELS: Record<ContactDecision, string> = {
  invite: "מוזמן",
  decline: "לא מוזמן",
  maybe: "אולי",
  skip: "דילוג",
};
const CATEGORY_COLORS = ["#e11d48", "#d97706", "#059669", "#2563eb", "#7c3aed"];
const BULK_UNASSIGNED = "__unassigned__";

type BrowserContacts = {
  getProperties: () => Promise<string[]>;
  select: (properties: string[], options: { multiple: boolean }) => Promise<PickedContact[]>;
};

function browserContacts(): BrowserContacts | null {
  if (typeof window === "undefined" || !window.isSecureContext || window.top !== window.self)
    return null;
  const manager = (navigator as Navigator & { contacts?: BrowserContacts }).contacts;
  return manager ?? null;
}

function ContactAvatar({ photo, fullName }: { photo?: Blob; fullName: string }) {
  const [image, setImage] = useState<{ source: Blob; url: string } | null>(null);
  const [failedPhoto, setFailedPhoto] = useState<Blob | null>(null);
  useEffect(() => {
    setFailedPhoto(null);
    if (!photo) {
      setImage(null);
      return;
    }
    let url: string;
    try {
      url = URL.createObjectURL(photo);
    } catch {
      setImage(null);
      return;
    }
    setImage({ source: photo, url });
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  if (photo && image?.source === photo && failedPhoto !== photo) {
    return (
      <img
        src={image.url}
        alt=""
        onError={() => setFailedPhoto(photo)}
        className="h-12 w-12 shrink-0 rounded-full object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-rose/10 text-base font-semibold text-rose"
    >
      {fullName
        .trim()
        .split(/\s+/u)
        .slice(0, 2)
        .map((part) => part[0])
        .join("")}
    </span>
  );
}

export function ContactImportDialog({
  scopeId,
  existingGuests,
  readOnly,
  onAdd,
  onClose,
}: ContactImportDialogProps) {
  const [rows, setRows] = useState<ContactPreview[] | null>(null);
  const [choices, setChoices] = useState<Record<number, ContactDecision>>({});
  const [phones, setPhones] = useState<Record<number, string>>({});
  const [groupSizes, setGroupSizes] = useState<Record<number, string>>({});
  const [categoryIds, setCategoryIds] = useState<Record<number, string>>({});
  const [sides, setSides] = useState<Record<number, GuestSide>>({});
  const [categories, setCategories] = useState<DraftCategory[]>([]);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [newCategoryColor, setNewCategoryColor] = useState(CATEGORY_COLORS[0]);
  const [pendingDeleteCategoryId, setPendingDeleteCategoryId] = useState<string | null>(null);
  const [bulkCategoryId, setBulkCategoryId] = useState("");
  const [bulkMessage, setBulkMessage] = useState("");
  const [history, setHistory] = useState<ContactDecisionHistoryEntry[]>([]);
  const [cardTransition, setCardTransition] = useState<CardTransition>("undo");
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [saved, setSaved] = useState<number[]>([]);
  const [uncertain, setUncertain] = useState<number[]>([]);
  const [reviewPage, setReviewPage] = useState(0);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pickerSupported, setPickerSupported] = useState<boolean | null>(() =>
    browserContacts() ? null : false,
  );
  const pickerHasIcon = useRef(false);
  const [manualName, setManualName] = useState("");
  const [manualPhone, setManualPhone] = useState("");
  const fileVersion = useRef(0);
  const mounted = useRef(true);
  const saveInFlight = useRef(false);
  const confirmedRef = useRef(new Set<number>());
  const uncertainRef = useRef(new Set<number>());
  const readOnlyRef = useRef(readOnly);
  const scopeRef = useRef(scopeId);
  const onAddRef = useRef(onAdd);
  const swipeStart = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const categorySequence = useRef(0);
  const reducedMotion = useReducedMotion();
  readOnlyRef.current = readOnly;
  scopeRef.current = scopeId;
  onAddRef.current = onAdd;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      fileVersion.current += 1;
    };
  }, []);

  useEffect(() => {
    const manager = browserContacts();
    if (!manager) {
      pickerHasIcon.current = false;
      setPickerSupported(false);
      return;
    }
    let active = true;
    void manager.getProperties().then(
      (properties) => {
        if (active) {
          pickerHasIcon.current = properties.includes("icon");
          setPickerSupported(properties.includes("name") && properties.includes("tel"));
        }
      },
      () => {
        if (active) {
          pickerHasIcon.current = false;
          setPickerSupported(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const currentIndex = useMemo(
    () => rows?.findIndex((row, index) => row.status === "ready" && !choices[index]) ?? -1,
    [choices, rows],
  );
  const pending = useMemo(
    () => getPendingInvitedContactIndexes(rows ?? [], choices, new Set(saved), new Set(uncertain)),
    [choices, rows, saved, uncertain],
  );
  const summary = useMemo(
    () => summarizeContactDecisions(rows ?? [], choices, new Set(saved)),
    [choices, rows, saved],
  );
  const invitedByCategory = useMemo(
    () =>
      summarizeInvitedByCategory(
        rows ?? [],
        choices,
        categoryIds,
        categories,
        new Set(saved),
        new Set(uncertain),
      ),
    [categoryIds, categories, choices, rows, saved, uncertain],
  );
  const current = currentIndex >= 0 ? rows?.[currentIndex] : null;
  const reviewWindow = getContactReviewWindow(rows?.length ?? 0, reviewPage, REVIEW_PAGE_SIZE);

  const choose = (index: number, choice: ContactDecision) => {
    if (
      !rows ||
      rows[index]?.status !== "ready" ||
      confirmedRef.current.has(index) ||
      uncertainRef.current.has(index) ||
      saving ||
      readOnly
    )
      return;
    if (choices[index] === choice) return;
    swipeStart.current = null;
    setDragX(0);
    setDragging(false);
    setBulkMessage("");
    setCardTransition(choice);
    setHistory((previous) => [...previous, { index, previous: choices[index] }]);
    setChoices((previous) => ({ ...previous, [index]: choice }));
  };

  const undo = () => {
    if (saving || !history.length) return;
    const result = rewindContactDecision(
      choices,
      history,
      new Set([...confirmedRef.current, ...uncertainRef.current]),
    );
    if (!result) return;
    swipeStart.current = null;
    setDragX(0);
    setDragging(false);
    setBulkMessage("");
    setCardTransition("undo");
    setChoices(result.choices);
    setHistory(result.history);
  };

  const createCategory = () => {
    if (saving || readOnly) return;
    const name = normalizeDraftCategoryName(
      newCategoryName,
      categories.map((category) => category.name),
    );
    if (!name) {
      setError("שם הקטגוריה חייב להיות ייחודי ובאורך עד 60 תווים.");
      return;
    }
    setCategories((previous) => [
      ...previous,
      { id: `draft-${++categorySequence.current}`, name, color: newCategoryColor },
    ]);
    setNewCategoryName("");
    setError("");
  };

  const renameCategory = (id: string, input: string) => {
    const category = categories.find((item) => item.id === id);
    if (
      !category ||
      [...confirmedRef.current, ...uncertainRef.current].some((index) => categoryIds[index] === id)
    )
      return category?.name ?? "";
    const name = normalizeDraftCategoryName(
      input,
      categories.map((item) => item.name),
      category.name,
    );
    if (!name) {
      setError("שם הקטגוריה חייב להיות ייחודי ובאורך עד 60 תווים.");
      return category.name;
    }
    setCategories((previous) =>
      previous.map((item) => (item.id === id ? { ...item, name } : item)),
    );
    setError("");
    return name;
  };

  const moveCategory = (id: string, offset: -1 | 1) => {
    setCategories((previous) => {
      const index = previous.findIndex((category) => category.id === id);
      const target = index + offset;
      if (index < 0 || target < 0 || target >= previous.length) return previous;
      const next = [...previous];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const deleteCategory = (id: string) => {
    if (
      [...confirmedRef.current, ...uncertainRef.current].some((index) => categoryIds[index] === id)
    )
      return;
    const assigned = Object.values(categoryIds).some((value) => value === id);
    if (assigned && pendingDeleteCategoryId !== id) {
      setPendingDeleteCategoryId(id);
      return;
    }
    setCategories((previous) => previous.filter((category) => category.id !== id));
    if (bulkCategoryId === id) setBulkCategoryId("");
    setBulkMessage("");
    setCategoryIds((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([, value]) => value !== id)),
    );
    setPendingDeleteCategoryId(null);
  };

  const bulkAssignCategory = () => {
    if (!rows || saving || readOnly || !bulkCategoryId) return;
    const categoryId = bulkCategoryId === BULK_UNASSIGNED ? null : bulkCategoryId;
    try {
      const result = assignCategoryToPendingInvites(
        rows,
        choices,
        categoryIds,
        new Set([...confirmedRef.current, ...uncertainRef.current]),
        categoryId,
        new Set(categories.map((category) => category.id)),
      );
      if (!result.count) {
        setBulkMessage("אין קבוצות מוזמנים ממתינות לשיוך.");
        return;
      }
      setCategoryIds(result.assignments);
      setBulkMessage(
        `השינוי הוחל על ${result.count} קבוצות בטיוטה. הוא יישמר רק לאחר שמירת המוזמנים.`,
      );
    } catch {
      setBulkMessage("הקטגוריה שנבחרה אינה זמינה. בחרו קטגוריה אחרת.");
    }
  };

  const appendContacts = (contacts: RawContact[]) => {
    setRows((previous) => {
      const existingRows = previous ?? [];
      const existingRaw = existingRows.map(({ fullName, phones }) => ({ fullName, phones }));
      const additions = prepareContactPreview([...existingRaw, ...contacts], existingGuests).slice(
        existingRows.length,
      );
      return [...existingRows, ...additions];
    });
    setError("");
  };

  const addManualContact = () => {
    if (saving || reading || readOnly) return;
    if (!manualName.trim() || !normalizePhone(manualPhone)) {
      setError("יש להזין שם ומספר טלפון תקין.");
      return;
    }
    appendContacts([{ fullName: manualName.trim(), phones: [manualPhone.trim()] }]);
    setManualName("");
    setManualPhone("");
  };

  const pickContacts = async () => {
    const manager = browserContacts();
    if (!manager || !pickerSupported || saving || reading || readOnly) return;
    const version = ++fileVersion.current;
    setReading(true);
    setError("");
    try {
      // select() must be called directly from this click; permission is per use.
      const selected = await manager.select(
        pickerHasIcon.current ? ["name", "tel", "icon"] : ["name", "tel"],
        { multiple: true },
      );
      if (!mounted.current || version !== fileVersion.current) return;
      if (selected.length) appendContacts(fromPickedContacts(selected));
    } catch (cause) {
      if (
        mounted.current &&
        version === fileVersion.current &&
        !(cause instanceof DOMException && cause.name === "AbortError")
      ) {
        setError("בחירת אנשי הקשר לא זמינה כרגע. אפשר להשתמש בקובץ או בהזנה ידנית.");
      }
    } finally {
      if (mounted.current && version === fileVersion.current) setReading(false);
    }
  };

  const readFile = async (file: File) => {
    if (saving || saveInFlight.current) return;
    const version = ++fileVersion.current;
    setError("");
    setReading(true);
    try {
      const extension = file.name.toLowerCase().split(".").pop();
      if (extension === "xls")
        throw new Error("קובצי XLS ישנים אינם נתמכים. שמרו את הקובץ כ־XLSX או CSV.");
      if (extension !== "csv" && extension !== "vcf" && extension !== "xlsx")
        throw new Error("יש לבחור קובץ XLSX, CSV או VCF.");
      if (file.size > MAX_FILE_BYTES) throw new Error("הקובץ גדול מדי. הגודל המרבי הוא 5MB.");
      const contacts =
        extension === "xlsx"
          ? await readContactSpreadsheet(file)
          : extension === "vcf"
            ? parseVCardContacts(await file.text())
            : parseContactCsv(await file.text());
      if (!mounted.current || version !== fileVersion.current) return;
      if (!contacts.length) throw new Error("לא נמצאו אנשי קשר בקובץ.");
      const nextRows = prepareContactPreview(contacts, existingGuests);
      setRows(nextRows);
      swipeStart.current = null;
      setDragX(0);
      setDragging(false);
      setChoices({});
      setPhones({});
      setGroupSizes({});
      setCategoryIds({});
      setSides({});
      setCategories([]);
      setNewCategoryName("");
      setNewCategoryColor(CATEGORY_COLORS[0]);
      setPendingDeleteCategoryId(null);
      setBulkCategoryId("");
      setBulkMessage("");
      categorySequence.current = 0;
      setHistory([]);
      confirmedRef.current.clear();
      uncertainRef.current.clear();
      setSaved([]);
      setUncertain([]);
      setReviewPage(0);
      setFileName(file.name);
    } catch (cause) {
      if (mounted.current && version === fileVersion.current) {
        setError(cause instanceof Error ? cause.message : "לא הצלחנו לקרוא את הקובץ.");
      }
    } finally {
      if (mounted.current && version === fileVersion.current) setReading(false);
    }
  };

  const saveInvited = async () => {
    if (!rows || reading || readOnlyRef.current || saveInFlight.current) return;
    const currentPending = getPendingInvitedContactIndexes(
      rows,
      choices,
      confirmedRef.current,
      uncertainRef.current,
    );
    if (!currentPending.length) return;
    saveInFlight.current = true;
    const startingScope = scopeId;
    setSaving(true);
    setError("");
    setBulkMessage("");
    let confirmedThisAttempt = 0;
    try {
      for (const index of currentPending) {
        if (!mounted.current || readOnlyRef.current || scopeRef.current !== startingScope) break;
        const row = rows[index];
        const phone = phones[index] ?? row.selectedPhone;
        const categoryName =
          categories.find((category) => category.id === categoryIds[index])?.name ?? null;
        let guest: NewGuest;
        try {
          guest = buildInvitedContactDraft(
            row,
            phone,
            Number(groupSizes[index] ?? "1"),
            categoryName,
            sides[index] ?? "משותף",
          );
        } catch {
          setError(
            `${confirmedThisAttempt} מוזמנים נשמרו בסבב הזה. בדקו את מספר הטלפון ואת כמות המוזמנים של ${row.fullName}; יתר הבחירות עדיין בטיוטה.`,
          );
          break;
        }
        let ok = false;
        try {
          ok = await onAddRef.current(guest);
        } catch {
          ok = false;
        }
        if (!mounted.current || scopeRef.current !== startingScope) break;
        if (!ok) {
          uncertainRef.current.add(index);
          setUncertain((previous) => (previous.includes(index) ? previous : [...previous, index]));
          setError(
            `${confirmedThisAttempt} מוזמנים נשמרו בוודאות בסבב הזה. לא ניתן לאמת אם ${row.fullName} נשמר; אל תנסו לשמור אותו שוב מהטיוטה. אפשר לשמור את שאר הנבחרים. אחר כך סגרו את החלון, רעננו את רשימת המוזמנים ופתחו ייבוא מחדש כדי לבדוק אותו.`,
          );
          break;
        }
        confirmedThisAttempt += 1;
        confirmedRef.current.add(index);
        setSaved((previous) => (previous.includes(index) ? previous : [...previous, index]));
      }
    } finally {
      saveInFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const discard = () => {
    if (!saving) onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="בחירת אנשי קשר להזמנה"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
      dir="rtl"
    >
      <div className="max-h-[94vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-border bg-card p-5 shadow-xl sm:rounded-2xl">
        <header className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-xl text-foreground">בחירת אנשי קשר להזמנה</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              בוחרים אנשי קשר, מחליטים את מי להזמין, ושומרים רק את מי שסימנתם. אין שליחה ל־WhatsApp
              בשלב הזה.
            </p>
          </div>
          <button
            type="button"
            onClick={discard}
            disabled={saving}
            aria-label="סגור וזרוק בחירות שלא נשמרו"
            className="rounded-full p-2 hover:bg-secondary disabled:opacity-50"
          >
            <X size={18} />
          </button>
        </header>

        <label className="flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-border p-4 text-center hover:bg-secondary/40">
          <Upload className="mb-2 text-rose" size={20} />
          <span className="text-sm font-medium">בחרו קובץ אנשי קשר XLSX, CSV או VCF</span>
          <span className="mt-1 text-xs text-muted-foreground">
            הקובץ נקרא בדפדפן בלבד · עד 5MB · ב־XLSX נקרא הגיליון הראשון, עד 2,000 שורות
          </span>
          <span className="text-xs text-muted-foreground">
            ב־Excel יש לשמור מספרי טלפון כטקסט כדי לשמר אפס מוביל.
          </span>
          <input
            type="file"
            accept=".xlsx,.xls,.csv,.vcf,text/csv,text/vcard"
            disabled={saving || reading}
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void readFile(file);
              event.target.value = "";
            }}
          />
        </label>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {pickerSupported === null ? (
            <p
              role="status"
              className="rounded-xl bg-secondary/50 p-3 text-xs text-muted-foreground"
            >
              בודקים אם אפשר לבחור אנשי קשר מהמכשיר…
            </p>
          ) : pickerSupported ? (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => void pickContacts()}
                disabled={saving || reading || readOnly}
                className="min-h-11 w-full rounded-xl border border-border px-4 text-sm hover:bg-secondary disabled:opacity-50"
              >
                בחרו אנשי קשר מהמכשיר
              </button>
              <p className="text-xs text-muted-foreground">
                תמונות שתבחרו לשתף יוצגו רק בטיוטה ולא יישמרו עם המוזמנים.
              </p>
            </div>
          ) : (
            <p className="rounded-xl bg-secondary/50 p-3 text-xs text-muted-foreground">
              בחירת אנשי קשר מהמכשיר דורשת דפדפן תומך וחיבור מאובטח (HTTPS). בכתובת מקומית ב־HTTP
              אפשר לייבא קובץ VCF, CSV או Excel, או להזין אנשי קשר ידנית.
            </p>
          )}
          <div className="grid gap-2 rounded-xl border border-border p-3 sm:col-span-2 sm:grid-cols-[1fr_1fr_auto]">
            <input
              value={manualName}
              onChange={(event) => setManualName(event.target.value)}
              placeholder="שם איש הקשר"
              aria-label="שם איש הקשר להזנה ידנית"
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border bg-background px-3 text-sm"
            />
            <input
              value={manualPhone}
              onChange={(event) => setManualPhone(event.target.value)}
              placeholder="מספר טלפון"
              aria-label="מספר טלפון להזנה ידנית"
              inputMode="tel"
              dir="ltr"
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border bg-background px-3 text-sm"
            />
            <button
              type="button"
              onClick={addManualContact}
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border px-3 text-sm hover:bg-secondary disabled:opacity-50"
            >
              הוסף לבדיקה
            </button>
          </div>
        </div>

        {fileName && <p className="mt-2 text-xs text-muted-foreground">קובץ: {fileName}</p>}
        {reading && (
          <p className="mt-3 flex items-center gap-2 text-sm">
            <Loader2 size={16} className="animate-spin" /> קוראים אנשי קשר…
          </p>
        )}
        {error && (
          <p
            role="alert"
            className="mt-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
          >
            {error}
          </p>
        )}

        {rows && (
          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="rounded-full bg-secondary px-3 py-1">{rows.length} בתצוגה</span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.invited} קבוצות להזמנה
              </span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.declined} לא מוזמנים
              </span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.maybe} אולי</span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.skipped} דולגו</span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.blocked} דורשים בדיקה
              </span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.saved} נשמרו</span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.undecided} טרם נבדקו
              </span>
            </div>
            <div className="space-y-1 text-xs text-muted-foreground">
              <div className="flex justify-between gap-2">
                <span>התקדמות בבחירה</span>
                <span>
                  {summary.decided} מתוך {summary.eligible} · {summary.percent}%
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="התקדמות בבחירת אנשי קשר"
                aria-valuenow={summary.decided}
                aria-valuemin={0}
                aria-valuemax={summary.eligible || 1}
                className="h-2 overflow-hidden rounded-full bg-secondary"
              >
                <div
                  className="h-full rounded-full bg-rose"
                  style={{
                    width: `${summary.percent}%`,
                  }}
                />
              </div>
            </div>

            {invitedByCategory.length > 0 && (
              <div
                className="rounded-xl border border-border bg-background p-3 text-sm"
                aria-label="קבוצות הזמנה לפי קטגוריה"
              >
                <h3 className="font-medium">קבוצות הזמנה לפי קטגוריה</h3>
                <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                  {invitedByCategory.map((category) => (
                    <li
                      key={category.categoryId ?? "unassigned"}
                      className="flex flex-wrap justify-between gap-2"
                    >
                      <span>{category.name}</span>
                      <span>
                        {category.count} קבוצות · {category.saved} נשמרו · {category.pending}{" "}
                        ממתינות לשמירה
                        {category.uncertain > 0 && ` · ${category.uncertain} דורשות אימות`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <details className="rounded-xl border border-border bg-background p-3 text-sm">
              <summary className="cursor-pointer font-medium">
                קטגוריות מותאמות בטיוטה ({categories.length})
              </summary>
              <p className="mt-2 text-xs text-muted-foreground">
                שם הקטגוריה נשלח רק עם מוזמן שנשמר. צבע וסדר משמשים לתצוגה כאן בלבד ואינם נשמרים
                במערכת.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <input
                  value={newCategoryName}
                  onChange={(event) => setNewCategoryName(event.target.value)}
                  maxLength={60}
                  disabled={saving || readOnly}
                  placeholder="שם קטגוריה חדשה"
                  aria-label="שם קטגוריה חדשה"
                  className="min-h-10 min-w-36 flex-1 rounded-lg border border-border bg-card px-3"
                />
                <input
                  type="color"
                  value={newCategoryColor}
                  onChange={(event) => setNewCategoryColor(event.target.value)}
                  disabled={saving || readOnly}
                  aria-label="צבע קטגוריה חדשה"
                  className="h-10 w-12 rounded-lg border border-border bg-card p-1"
                />
                <button
                  type="button"
                  onClick={createCategory}
                  disabled={saving || readOnly}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                >
                  צור קטגוריה
                </button>
              </div>
              {categories.length > 0 && (
                <div className="mt-3 space-y-2">
                  {categories.map((category, index) => {
                    const usedByFinalized = [...saved, ...uncertain].some(
                      (rowIndex) => categoryIds[rowIndex] === category.id,
                    );
                    const assigned = Object.values(categoryIds).filter(
                      (id) => id === category.id,
                    ).length;
                    return (
                      <div
                        key={category.id}
                        className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-2"
                      >
                        <input
                          key={`${category.id}:${category.name}`}
                          defaultValue={category.name}
                          disabled={saving || readOnly || usedByFinalized}
                          maxLength={60}
                          aria-label={`שם קטגוריה ${category.name}`}
                          onBlur={(event) => {
                            event.target.value = renameCategory(category.id, event.target.value);
                          }}
                          className="min-h-9 min-w-28 flex-1 rounded-md border border-border bg-card px-2"
                        />
                        <input
                          type="color"
                          value={category.color}
                          onChange={(event) =>
                            setCategories((previous) =>
                              previous.map((item) =>
                                item.id === category.id
                                  ? { ...item, color: event.target.value }
                                  : item,
                              ),
                            )
                          }
                          disabled={saving || readOnly}
                          aria-label={`צבע קטגוריה ${category.name}`}
                          className="h-9 w-10 rounded-md border border-border bg-card p-1"
                        />
                        <button
                          type="button"
                          onClick={() => moveCategory(category.id, -1)}
                          disabled={saving || readOnly || index === 0}
                          aria-label={`העבר את ${category.name} למעלה`}
                          className="rounded-md border border-border px-2 py-1 disabled:opacity-40"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          onClick={() => moveCategory(category.id, 1)}
                          disabled={saving || readOnly || index === categories.length - 1}
                          aria-label={`העבר את ${category.name} למטה`}
                          className="rounded-md border border-border px-2 py-1 disabled:opacity-40"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteCategory(category.id)}
                          disabled={saving || readOnly || usedByFinalized}
                          className="rounded-md border border-destructive/30 px-2 py-1 text-destructive disabled:opacity-40"
                        >
                          מחק
                        </button>
                        {usedByFinalized && (
                          <span className="w-full text-xs text-muted-foreground">
                            הקטגוריה נשמרה או דורשת אימות אצל מוזמן; אי אפשר לשנות או למחוק אותה
                            כאן.
                          </span>
                        )}
                        {pendingDeleteCategoryId === category.id && !usedByFinalized && (
                          <div className="flex w-full flex-wrap items-center gap-2 rounded-md bg-gold/10 p-2 text-xs">
                            <span>
                              הקטגוריה משויכת ל־{assigned} טיוטות. לחיצה נוספת על ״מחק״ תסיר את
                              השיוך המקומי.
                            </span>
                            <button
                              type="button"
                              onClick={() => setPendingDeleteCategoryId(null)}
                              className="underline"
                            >
                              ביטול
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </details>

            <section
              className="rounded-xl border border-border bg-background p-3 text-sm"
              aria-label="שיוך קטגוריה למספר קבוצות"
            >
              <h3 className="font-medium">שיוך קטגוריה לקבוצות שנבחרו</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                השיוך יחול רק על {pending.length} קבוצות שנבחרו להזמנה ועדיין לא נשמרו. הוא לא ישנה
                מוזמנים שכבר נשמרו.
              </p>
              {pending.length === 0 ? (
                <p className="mt-2 text-xs text-muted-foreground">
                  אין קבוצות מוזמנים ממתינות לשיוך.
                </p>
              ) : (
                <div className="mt-3 flex flex-wrap gap-2">
                  <select
                    value={bulkCategoryId}
                    onChange={(event) => {
                      setBulkCategoryId(event.target.value);
                      setBulkMessage("");
                    }}
                    disabled={saving || readOnly}
                    aria-label="קטגוריה לשיוך קבוצתי"
                    className="min-h-10 min-w-40 flex-1 rounded-lg border border-border bg-card px-3 disabled:opacity-50"
                  >
                    <option value="">בחרו קטגוריה</option>
                    <option value={BULK_UNASSIGNED}>ללא קטגוריה (הסרת שיוך)</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={bulkAssignCategory}
                    disabled={saving || readOnly || !bulkCategoryId}
                    className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                  >
                    החל על {pending.length} קבוצות
                  </button>
                </div>
              )}
              {pending.length > 0 && !bulkCategoryId && (
                <p className="mt-2 text-xs text-muted-foreground">
                  בחרו קטגוריה כדי לשייך אותה לכל הקבוצות הממתינות, או בחרו ״ללא קטגוריה״ להסרת
                  שיוך.
                </p>
              )}
              {bulkMessage && (
                <p role="status" className="mt-2 text-xs text-foreground">
                  {bulkMessage}
                </p>
              )}
            </section>

            {summary.eligible > 0 && (
              <div className="relative pb-3">
                {current && (
                  <>
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-6 bottom-0 top-5 rounded-2xl border border-border bg-secondary/60"
                    />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-3 bottom-1 top-3 rounded-2xl border border-border bg-card"
                    />
                  </>
                )}
                <AnimatePresence mode="wait" initial={false} custom={cardTransition}>
                  {current && (
                    <motion.div
                      key={`${fileName}:${currentIndex}`}
                      custom={cardTransition}
                      variants={reducedMotion ? REDUCED_CARD_VARIANTS : CARD_VARIANTS}
                      initial="enter"
                      animate="center"
                      exit="exit"
                      transition={
                        reducedMotion
                          ? { duration: 0 }
                          : { type: "spring", stiffness: 390, damping: 32, mass: 0.8 }
                      }
                    >
                      <motion.div
                        animate={{
                          x: reducedMotion ? 0 : dragX,
                          rotate: reducedMotion ? 0 : dragX / 28,
                        }}
                        transition={
                          dragging || reducedMotion
                            ? { duration: 0 }
                            : { type: "spring", stiffness: 390, damping: 32, mass: 0.8 }
                        }
                        tabIndex={0}
                        aria-label={`${current.fullName}, ${current.selectedPhone}. החלקה ימינה להזמנה או שמאלה ללא הזמנה. חצים מאפשרים גם אולי ודילוג`}
                        onKeyDown={(event) => {
                          if ((event.target as HTMLElement).closest("button, select, input"))
                            return;
                          const keyboardChoices: Partial<Record<string, ContactDecision>> = {
                            ArrowRight: "invite",
                            ArrowLeft: "decline",
                            ArrowUp: "maybe",
                            ArrowDown: "skip",
                          };
                          const choice = keyboardChoices[event.key];
                          if (!choice) return;
                          event.preventDefault();
                          choose(currentIndex, choice);
                        }}
                        onPointerDown={(event) => {
                          if (
                            (event.target as HTMLElement).closest("button, select, input, label") ||
                            readOnly ||
                            saving ||
                            (event.pointerType === "mouse" && event.button !== 0)
                          )
                            return;
                          swipeStart.current = {
                            x: event.clientX,
                            y: event.clientY,
                            pointerId: event.pointerId,
                          };
                          event.currentTarget.setPointerCapture(event.pointerId);
                          setDragging(true);
                        }}
                        onPointerMove={(event) => {
                          const start = swipeStart.current;
                          if (!start || start.pointerId !== event.pointerId) return;
                          const dx = event.clientX - start.x;
                          const dy = event.clientY - start.y;
                          if (Math.abs(dx) >= 6 && Math.abs(dx) >= Math.abs(dy) * 1.2) {
                            setDragX(Math.max(-160, Math.min(160, dx)));
                          } else if (Math.abs(dy) > Math.abs(dx)) {
                            setDragX(0);
                          }
                        }}
                        onPointerUp={(event) => {
                          const start = swipeStart.current;
                          if (!start || start.pointerId !== event.pointerId) return;
                          swipeStart.current = null;
                          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                            event.currentTarget.releasePointerCapture(event.pointerId);
                          }
                          setDragX(0);
                          setDragging(false);
                          const choice = classifyContactSwipe(
                            event.clientX - start.x,
                            event.clientY - start.y,
                            event.pointerType,
                          );
                          if (choice) choose(currentIndex, choice);
                        }}
                        onPointerCancel={() => {
                          swipeStart.current = null;
                          setDragX(0);
                          setDragging(false);
                        }}
                        style={{ touchAction: "pan-y" }}
                        className={`relative z-10 rounded-2xl border p-5 shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-rose ${
                          dragX >= 40
                            ? "border-success bg-success/10"
                            : dragX <= -40
                              ? "border-destructive bg-destructive/10"
                              : "border-border bg-background"
                        }`}
                      >
                        {Math.abs(dragX) >= 40 && (
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute left-4 top-4 rounded-full px-2 py-1 text-xs font-semibold ${
                              dragX > 0
                                ? "bg-success/15 text-success"
                                : "bg-destructive/15 text-destructive"
                            }`}
                          >
                            {dragX > 0 ? "להזמין" : "לא להזמין"}
                          </span>
                        )}
                        <p className="text-xs text-muted-foreground">
                          איש קשר {currentIndex + 1} מתוך {rows.length}
                        </p>
                        <div className="mt-3 flex items-center gap-3">
                          <ContactAvatar photo={current.photo} fullName={current.fullName} />
                          <h3 className="font-display text-xl">{current.fullName}</h3>
                        </div>
                        {current.normalizedPhones.length > 1 ? (
                          <label className="mt-3 block text-sm">
                            מספר להזמנה
                            <select
                              value={phones[currentIndex] ?? current.selectedPhone ?? ""}
                              onChange={(event) =>
                                setPhones((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value,
                                }))
                              }
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                              dir="ltr"
                            >
                              {current.normalizedPhones.map((phone) => (
                                <option key={phone} value={phone}>
                                  {phone}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : (
                          <p className="mt-1 text-sm" dir="ltr">
                            {current.selectedPhone}
                          </p>
                        )}
                        <div className="mt-4 grid gap-2 sm:grid-cols-2">
                          <label className="text-sm">
                            כמות מוזמנים בקבוצה
                            <input
                              type="number"
                              min={1}
                              step={1}
                              value={groupSizes[currentIndex] ?? "1"}
                              onChange={(event) =>
                                setGroupSizes((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            />
                          </label>
                          <label className="text-sm">
                            קטגוריה מותאמת
                            <select
                              value={categoryIds[currentIndex] ?? ""}
                              onChange={(event) =>
                                setCategoryIds((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            >
                              <option value="">ללא קטגוריה</option>
                              {categories.map((category) => (
                                <option key={category.id} value={category.id}>
                                  {category.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="text-sm">
                            צד באירוע
                            <select
                              value={sides[currentIndex] ?? "משותף"}
                              onChange={(event) =>
                                setSides((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value as GuestSide,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            >
                              {SIDES.map((side) => (
                                <option key={side} value={side}>
                                  {side}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="mt-5 grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "invite")}
                            disabled={readOnly || saving}
                            className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-rose px-3 text-sm font-medium text-white disabled:opacity-50"
                          >
                            <Check size={16} /> להזמין
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "decline")}
                            disabled={readOnly || saving}
                            className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            <ArrowLeft size={16} /> לא להזמין
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "maybe")}
                            disabled={readOnly || saving}
                            className="min-h-11 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            אולי
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "skip")}
                            disabled={readOnly || saving}
                            className="min-h-11 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            דלג לעת עתה
                          </button>
                        </div>
                        <p className="mt-2 text-center text-xs text-muted-foreground">
                          במגע: החלקה ימינה להזמין או שמאלה לא להזמין. גלילה למעלה ולמטה נשארת
                          זמינה. במקלדת: חצים לארבע ההחלטות.
                        </p>
                      </motion.div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            )}

            {!current && summary.eligible > 0 && (
              <p
                className="rounded-xl border border-border bg-secondary/50 p-3 text-sm"
                role="status"
              >
                כל אנשי הקשר הזמינים סווגו. אפשר לשנות החלטות ברשימה למטה, לשמור את המוזמנים שנבחרו
                או לסגור ולהשליך את הטיוטה.
              </p>
            )}

            <div
              className="max-h-64 space-y-2 overflow-y-auto rounded-xl border border-border p-2 text-sm"
              aria-label="סקירת החלטות אנשי קשר"
            >
              {rows.slice(reviewWindow.start, reviewWindow.end).map((row, offset) => {
                const index = reviewWindow.start + offset;
                const isSaved = saved.includes(index);
                const isUncertain = uncertain.includes(index);
                return (
                  <div key={`${index}-${row.fullName}`} className="rounded-lg bg-secondary/50 p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 font-medium">{row.fullName || "ללא שם"}</span>
                      {row.status === "ready" && !isSaved && !isUncertain ? (
                        <select
                          aria-label={`החלטה עבור ${row.fullName}`}
                          value={choices[index] ?? ""}
                          onChange={(event) => {
                            if (event.target.value)
                              choose(index, event.target.value as ContactDecision);
                          }}
                          disabled={saving || readOnly}
                          className="min-h-9 rounded-lg border border-border bg-card px-2 text-xs disabled:opacity-50"
                        >
                          <option value="">טרם נבחר</option>
                          {(Object.entries(DECISION_LABELS) as [ContactDecision, string][]).map(
                            ([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ),
                          )}
                        </select>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {isSaved
                            ? "מוזמן נשמר"
                            : isUncertain
                              ? "שמירה לא ודאית — בדקו ברשימה"
                              : STATUS_LABEL[row.status]}
                        </span>
                      )}
                    </div>
                    {row.status === "ready" && choices[index] === "invite" && (
                      <div className="mt-2 grid gap-2 sm:grid-cols-3">
                        {row.normalizedPhones.length > 1 && (
                          <label className="text-xs">
                            מספר להזמנה
                            <select
                              value={phones[index] ?? row.selectedPhone ?? ""}
                              onChange={(event) =>
                                setPhones((previous) => ({
                                  ...previous,
                                  [index]: event.target.value,
                                }))
                              }
                              disabled={saving || readOnly || isSaved || isUncertain}
                              dir="ltr"
                              className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                            >
                              <option value="" disabled>
                                בחרו מספר
                              </option>
                              {row.normalizedPhones.map((phone) => (
                                <option key={phone} value={phone}>
                                  {phone}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        <label className="text-xs">
                          כמות בקבוצה
                          <input
                            type="number"
                            min={1}
                            step={1}
                            value={groupSizes[index] ?? "1"}
                            onChange={(event) =>
                              setGroupSizes((previous) => ({
                                ...previous,
                                [index]: event.target.value,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isUncertain}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          />
                        </label>
                        <label className="text-xs">
                          קטגוריה
                          <select
                            value={categoryIds[index] ?? ""}
                            onChange={(event) =>
                              setCategoryIds((previous) => ({
                                ...previous,
                                [index]: event.target.value,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isUncertain}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          >
                            <option value="">ללא קטגוריה</option>
                            {categories.map((category) => (
                              <option key={category.id} value={category.id}>
                                {category.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="text-xs">
                          צד באירוע
                          <select
                            value={sides[index] ?? "משותף"}
                            onChange={(event) =>
                              setSides((previous) => ({
                                ...previous,
                                [index]: event.target.value as GuestSide,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isUncertain}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          >
                            {SIDES.map((side) => (
                              <option key={side} value={side}>
                                {side}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {reviewWindow.pages > 1 && (
              <nav
                aria-label="עמודי סקירת אנשי קשר"
                className="flex flex-wrap items-center justify-center gap-2 text-xs"
              >
                <button
                  type="button"
                  onClick={() => setReviewPage((page) => Math.max(0, page - 1))}
                  disabled={reviewWindow.page === 0}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                >
                  הקודם
                </button>
                <label className="flex items-center gap-2">
                  עמוד
                  <input
                    key={reviewWindow.page}
                    type="number"
                    min={1}
                    max={reviewWindow.pages}
                    step={1}
                    defaultValue={reviewWindow.page + 1}
                    onBlur={(event) => {
                      const requested = Number(event.currentTarget.value);
                      if (Number.isSafeInteger(requested) && requested >= 1) {
                        const next = Math.min(requested, reviewWindow.pages);
                        setReviewPage(next - 1);
                        event.currentTarget.value = String(next);
                      } else {
                        event.currentTarget.value = String(reviewWindow.page + 1);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    aria-label="מעבר לעמוד סקירת אנשי קשר"
                    className="min-h-10 w-16 rounded-lg border border-border bg-card px-2 text-center"
                  />
                  מתוך {reviewWindow.pages}
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setReviewPage((page) => Math.min(reviewWindow.pages - 1, page + 1))
                  }
                  disabled={reviewWindow.page === reviewWindow.pages - 1}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                >
                  הבא
                </button>
              </nav>
            )}

            <footer className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={undo}
                disabled={
                  saving ||
                  readOnly ||
                  !history.some(
                    (entry) => !saved.includes(entry.index) && !uncertain.includes(entry.index),
                  )
                }
                className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
              >
                <RotateCcw size={15} /> בטל בחירה אחרונה
              </button>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={discard}
                  disabled={saving}
                  className="min-h-10 rounded-xl border border-border px-4 text-sm disabled:opacity-50"
                >
                  סגור והשלך טיוטה
                </button>
                <button
                  type="button"
                  onClick={() => void saveInvited()}
                  disabled={saving || reading || readOnly || !pending.length}
                  className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
                >
                  {saving && <Loader2 size={16} className="animate-spin" />}
                  שמור {pending.length} מוזמנים שנבחרו
                </button>
              </div>
            </footer>
            {summary.undecided > 0 && pending.length > 0 && (
              <p className="text-xs text-muted-foreground">
                אפשר לשמור את המוזמנים שנבחרו ולהמשיך לבדוק את השאר בחלון הזה. בחירות שלא נשמרו
                יימחקו אם תסגרו אותו.
              </p>
            )}
            {saved.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {saved.length} מוזמנים כבר נשמרו במערכת ויישארו גם לאחר סגירה. יתר הבחירות
                והקטגוריות המקומיות יימחקו.
              </p>
            )}
            {uncertain.length > 0 && (
              <p role="status" className="text-sm text-destructive">
                {uncertain.length} שמירות דורשות אימות. השורות האלה לא יישלחו שוב מהטיוטה. אחרי
                שמירת שאר הנבחרים, סגרו את החלון, רעננו את רשימת המוזמנים ופתחו את הייבוא מחדש כדי
                לבדוק אותן.
              </p>
            )}
            {readOnly && (
              <p className="text-sm text-destructive">
                סביבת העבודה במצב צפייה בלבד. שמירת מוזמנים אינה זמינה.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
