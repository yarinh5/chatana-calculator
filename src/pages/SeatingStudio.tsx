import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Copy,
  Download,
  Lock,
  Plus,
  Printer,
  RotateCcw,
  RotateCw,
  Trash2,
  Unlock,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { WorkspaceLoadError } from "@/components/WorkspaceLoadError";
import { SeatDiagram } from "@/components/seating/SeatDiagram";
import { SeatingNoticeReview } from "@/components/seating/SeatingNoticeReview";
import { resolveSeatingNoticeTarget, type SeatingNoticeFocus } from "@/lib/notifications";
import { TableSideEditor } from "@/components/seating/TableSideEditor";
import { LargeTableSeatEditor } from "@/components/seating/LargeTableSeatEditor";
import { GroupPlacesEditor } from "@/components/seating/GroupPlacesEditor";
import { ExistingPlaceMember } from "@/components/seating/ExistingPlaceMember";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import { useGuests } from "@/hooks/useGuests";
import { useGuestMembers } from "@/hooks/useGuestMembers";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRsvp } from "@/hooks/useRsvp";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import { useAuth } from "@/hooks/use-auth";
import { useSeatingBackground, type BackgroundPreview } from "@/hooks/useSeatingBackground";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  assessSeating,
  alignSeatingItems,
  addSeatingAssignment,
  setSeatingAssignmentMember,
  setSeatingAssignmentNumber,
  splitSeatingAssignment,
  backgroundPlacement,
  changeHallSettings,
  changeTableCapacity,
  changeTableDimensions,
  changeTableMetadata,
  changeSeatingTableNumber,
  clampTablePosition,
  DEFAULT_HALL,
  findVacantTablePosition,
  hallCanvasSize,
  hallDisplayLength,
  hallForPlan,
  hallMetersFromDisplay,
  nextSeatingTableNumber,
  pinchSeatingViewport,
  SEATING_SEAT_VISUAL_LIMIT,
  SEATING_GRID_STEP,
  seatingOccupancyState,
  seatingPrintBounds,
  seatSideRanges,
  seatingTableLabel,
  tableHalfExtents,
  snapHallPoint,
  snapTablePosition,
  tableDimensions,
  translateSeatingItems,
  type HallObject,
  type BackgroundFit,
  type SeatingHall,
  type SeatingPlan,
  type SeatingAssignment,
  type SeatingItemKey,
  type SeatingAlignment,
  type SeatingTable,
  type SeatingOccupancyState,
} from "@/lib/seating-domain";
import {
  addSeatingCandidateGroups,
  assertSeatingCandidateCount,
  filterSeatingCandidates,
  indexSeatingRsvps,
  remainingSeatingCandidateCount,
  type SeatingCandidateMode,
} from "@/lib/seating-guest-filter";
import { invitationTitle } from "@/lib/rsvp";
import { reconcileSeatingRsvp, seatingConflictTargets } from "@/lib/seating-rsvp";
import { summarizeSeatingPlan } from "@/lib/seating-summary";
import { newSecureUuid } from "@/lib/secure-uuid";
import {
  firstSeatingLayout,
  layoutIsDirty,
  loadedSeatingLayouts,
  matchesLayoutWrite,
  mergeSeatingLayouts,
  type LayoutState,
  type SeatingHistory,
} from "@/lib/seating-layout-state";
import {
  parseSeatingLayouts,
  parseSeatingSave,
  snapshotSeatingLayout,
  type SavedSeatingLayout,
} from "@/lib/seating-persistence";

type Viewport = { x: number; y: number; width: number; height: number };
type PrintPaper = "A4" | "A3";
type PrintOrientation = "portrait" | "landscape";
type PrintContent = "map" | "both" | "list";
const OCCUPANCY_STATES = ["empty", "partial", "full", "over"] as const;
const OCCUPANCY_PRESENTATION: Record<
  SeatingOccupancyState,
  { label: string; fill: string; stroke: string }
> = {
  empty: { label: "ריק", fill: "#fff7e7", stroke: "#9f8c75" },
  partial: { label: "פנוי חלקית", fill: "#dcfce7", stroke: "#15803d" },
  full: { label: "מלא", fill: "#dbeafe", stroke: "#1d4ed8" },
  over: { label: "חריגה מקיבולת", fill: "#fee2e2", stroke: "#b91c1c" },
};
type Drag =
  | {
      kind: "table" | "object";
      pointerId: number;
      targetId: string;
      startX: number;
      startY: number;
      x: number;
      y: number;
      currentX: number;
      currentY: number;
      moved: boolean;
      view: Viewport;
    }
  | {
      kind: "group";
      pointerId: number;
      targetKey: SeatingItemKey;
      keys: SeatingItemKey[];
      startX: number;
      startY: number;
      view: Viewport;
      moved: boolean;
      nextPlan: SeatingPlan | null;
    }
  | { kind: "pan"; pointerId: number; startX: number; startY: number; view: Viewport };

function fitViewport(hall: SeatingHall): Viewport {
  return { x: 0, y: 0, ...hallCanvasSize(hall) };
}
const INITIAL_VIEW = fitViewport(DEFAULT_HALL);
const EMPTY_PLAN: SeatingPlan = { tables: [], objects: [], assignments: [], hall: DEFAULT_HALL };

async function fetchSavedLayouts(eventId: string): Promise<SavedSeatingLayout[]> {
  const { data, error } = await withRequestDeadline((signal) =>
    supabase.rpc("list_seating_layouts", { _event_id: eventId }).abortSignal(signal),
  );
  if (error) throw error;
  return parseSeatingLayouts(data, eventId);
}

function seatingWriteMessage(cause: unknown, defaultMessage: string): string {
  if (seatingErrorMessage(cause).includes("SEATING_BACKGROUND_UNAVAILABLE"))
    return "לא ניתן לצרף את התמונה. בחרו אותה מחדש או הסירו את הרקע ונסו לשמור שוב.";
  if (isSeatingVersionConflict(cause))
    return "הסקיצה השתנתה בחלון אחר. העריכה שלכם נשמרה כאן בלבד; שכפלו אותה כחלופה חדשה או רעננו אחרי בדיקה.";
  if (
    seatingErrorCode(cause) === "22023" &&
    seatingErrorMessage(cause).includes("SEATING_LAST_LAYOUT_REQUIRED")
  )
    return "אי אפשר למחוק את החלופה השמורה האחרונה. צרו ושמרו חלופה נוספת לפני המחיקה.";
  if (seatingErrorCode(cause) === "22023")
    return "נתוני הסקיצה אינם תקינים לשמירה. בדקו את מספר המוזמנים בכל שולחן ואת פרטי החלופה.";
  return defaultMessage;
}

function seatingErrorCode(cause: unknown): string | null {
  return !!cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : null;
}

function seatingErrorMessage(cause: unknown): string {
  return !!cause &&
    typeof cause === "object" &&
    "message" in cause &&
    typeof cause.message === "string"
    ? cause.message
    : "";
}

function isSeatingVersionConflict(cause: unknown): boolean {
  return ["PT409", "40001"].includes(seatingErrorCode(cause) ?? "");
}

function isSeatingKnownRejection(cause: unknown): boolean {
  return ["PT409", "40001", "42501", "22023"].includes(seatingErrorCode(cause) ?? "");
}

function formatPrintWeddingDate(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return new Intl.DateTimeFormat("he-IL", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}
const SHAPES: { value: SeatingTable["shape"]; label: string }[] = [
  { value: "round", label: "עגול" },
  { value: "square", label: "מרובע" },
  { value: "rectangle", label: "מלבני" },
];
const OBJECT_KINDS: { value: HallObject["kind"]; label: string }[] = [
  { value: "dance_floor", label: "רחבת ריקודים" },
  { value: "canopy", label: "חופה" },
  { value: "stage", label: "במה" },
  { value: "dj", label: "DJ" },
  { value: "bar", label: "בר" },
  { value: "entrance", label: "כניסה" },
  { value: "exit", label: "יציאה" },
  { value: "reception", label: "קבלת פנים" },
  { value: "gift_station", label: "עמדת מתנות" },
  { value: "buffet", label: "בופה" },
  { value: "wall", label: "מחיצה" },
  { value: "zone", label: "אזור באולם" },
  { value: "custom", label: "טקסט חופשי" },
];

export default function SeatingStudio() {
  const workspace = useWorkspace();
  const { user } = useAuth();
  const subscription = useSubscription(workspace.activeEventId, { includeExpenseCount: false });
  const canView = !!workspace.activeWorkspace && workspace.can("seating_view");
  const canEdit = canView && workspace.can("seating_edit") && subscription.canEdit;
  const canViewGuests = canView && workspace.can("guests_view");
  const canViewRsvp = canViewGuests && workspace.can("rsvp_view");

  if (workspace.loading) return <PageState title="טוענים את סביבת העבודה" />;
  if (workspace.error) return <WorkspaceLoadError />;
  if (!workspace.activeWorkspace) return <PageState title="אין סביבת עבודה פעילה" />;
  if (!canView) return <PageState title="אין לך הרשאה לצפייה בסקיצת האולם" />;

  return (
    <div
      dir="rtl"
      className="min-h-screen bg-background print:min-h-0 print:bg-white text-foreground"
    >
      <AppTopBar subscription={subscription} />
      <Studio
        key={user?.id + ":" + workspace.activeEventId}
        eventName={workspace.activeWorkspace.event_name}
        weddingDate={workspace.activeWorkspace.wedding_date}
        eventId={workspace.activeWorkspace.event_id}
        canEdit={canEdit}
        canViewGuests={canViewGuests}
        canViewRsvp={canViewRsvp}
        permissionChecking={subscription.loading}
        permissionError={!!subscription.error}
      />
    </div>
  );
}

function PageState({ title }: { title: string }) {
  return (
    <div
      dir="rtl"
      className="flex min-h-screen items-center justify-center bg-background px-4 text-center text-foreground"
    >
      {title}
    </div>
  );
}

function HallSettingsEditor({
  hall,
  canEdit,
  onSave,
}: {
  hall: SeatingHall;
  canEdit: boolean;
  onSave: (hall: SeatingHall) => void;
}) {
  const [unit, setUnit] = useState<SeatingHall["unit"]>(hall.unit);
  const [width, setWidth] = useState(String(hallDisplayLength(hall.widthMeters, hall.unit)));
  const [length, setLength] = useState(String(hallDisplayLength(hall.lengthMeters, hall.unit)));
  const [shape, setShape] = useState<SeatingHall["shape"]>(hall.shape);
  const [message, setMessage] = useState<string | null>(null);
  const unitLabel = unit === "m" ? "מטרים" : "רגל";

  return (
    <form
      aria-label="הגדרת האולם"
      className="mb-4 rounded-2xl border border-border bg-card p-3 print:hidden"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          onSave({
            widthMeters:
              Number(width) === hallDisplayLength(hall.widthMeters, unit)
                ? hall.widthMeters
                : hallMetersFromDisplay(Number(width), unit),
            lengthMeters:
              Number(length) === hallDisplayLength(hall.lengthMeters, unit)
                ? hall.lengthMeters
                : hallMetersFromDisplay(Number(length), unit),
            unit,
            shape,
          });
          setMessage(null);
        } catch (reason) {
          setMessage(reason instanceof Error ? reason.message : "מידות האולם אינן תקינות");
        }
      }}
    >
      <h2 className="mb-2 font-semibold">מידות וצורת האולם</h2>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_auto] lg:items-end">
        <label className="text-sm">
          רוחב ({unitLabel})
          <input
            type="number"
            min={unit === "m" ? 1 : 3.28}
            max={unit === "m" ? 200 : 656.17}
            step="0.01"
            required
            value={width}
            disabled={!canEdit}
            onChange={(event) => setWidth(event.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
          />
        </label>
        <label className="text-sm">
          אורך ({unitLabel})
          <input
            type="number"
            min={unit === "m" ? 1 : 3.28}
            max={unit === "m" ? 200 : 656.17}
            step="0.01"
            required
            value={length}
            disabled={!canEdit}
            onChange={(event) => setLength(event.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
          />
        </label>
        <label className="text-sm">
          יחידות
          <select
            value={unit}
            disabled={!canEdit}
            onChange={(event) => {
              const next = event.target.value as SeatingHall["unit"];
              setWidth(
                String(
                  hallDisplayLength(
                    hallMetersFromDisplay(Number(width), unit) || hall.widthMeters,
                    next,
                  ),
                ),
              );
              setLength(
                String(
                  hallDisplayLength(
                    hallMetersFromDisplay(Number(length), unit) || hall.lengthMeters,
                    next,
                  ),
                ),
              );
              setUnit(next);
            }}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
          >
            <option value="m">מטרים</option>
            <option value="ft">רגל (ft)</option>
          </select>
        </label>
        <label className="text-sm">
          צורת החלל
          <select
            value={shape}
            disabled={!canEdit}
            onChange={(event) => setShape(event.target.value as SeatingHall["shape"])}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
          >
            <option value="rectangle">מלבן</option>
            <option value="oval">אליפסה</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={!canEdit}
          className="min-h-10 rounded-lg border border-gold/50 bg-gold/10 px-3 py-2 text-sm disabled:opacity-40"
        >
          החל מידות
        </button>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        המידות הן הערכה לתכנון הושבה. שינוי חלל אינו מזיז שולחנות או מוחק שיבוצים; חריגות יסומנו
        לתיקון.
      </p>
      {message && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {message}
        </p>
      )}
    </form>
  );
}

function Studio({
  eventName,
  weddingDate,
  eventId,
  canEdit: canEditPermission,
  canViewGuests,
  canViewRsvp,
  permissionChecking,
  permissionError,
}: {
  eventName: string;
  weddingDate: string | null;
  eventId: string;
  canEdit: boolean;
  canViewGuests: boolean;
  canViewRsvp: boolean;
  permissionChecking: boolean;
  permissionError: boolean;
}) {
  const [layoutState, setLayoutState] = useState<LayoutState>(() => firstSeatingLayout(EMPTY_PLAN));
  const location = useLocation();
  const noticeFocus = resolveSeatingNoticeTarget(
    location.state,
    eventId,
    canViewGuests,
    canViewRsvp,
  );
  const [layoutLoading, setLayoutLoading] = useState(true);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);
  const layoutOperationRef = useRef(false);
  const layoutLoadVersionRef = useRef(0);
  const layoutMountedRef = useRef(true);
  const canEdit = canEditPermission && !layoutLoading && !layoutError && !layoutSaving;
  const currentDraft = layoutState.drafts.find((draft) => draft.id === layoutState.selectedId)!;
  const history = currentDraft.history;
  const setHistory = (update: SeatingHistory | ((current: SeatingHistory) => SeatingHistory)) => {
    setLayoutState((current) => ({
      ...current,
      drafts: current.drafts.map((draft) =>
        draft.id === current.selectedId
          ? { ...draft, history: typeof update === "function" ? update(draft.history) : update }
          : draft,
      ),
    }));
  };
  useEffect(() => {
    layoutMountedRef.current = true;
    const version = ++layoutLoadVersionRef.current;
    setLayoutLoading(true);
    setLayoutError(null);
    void fetchSavedLayouts(eventId).then(
      (rows) => {
        if (!layoutMountedRef.current || layoutLoadVersionRef.current !== version) return;
        setLayoutState(loadedSeatingLayouts(rows, EMPTY_PLAN));
        setLayoutLoading(false);
      },
      () => {
        if (!layoutMountedRef.current || layoutLoadVersionRef.current !== version) return;
        setLayoutError("לא הצלחנו לטעון את הסקיצות. נסו שוב לפני עריכה.");
        setLayoutLoading(false);
      },
    );
    return () => {
      layoutMountedRef.current = false;
      layoutLoadVersionRef.current += 1;
    };
  }, [eventId]);
  const hasUnsavedLayouts = layoutState.drafts.some(layoutIsDirty);
  useEffect(() => {
    if (!hasUnsavedLayouts) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsavedLayouts]);
  async function reloadLayouts() {
    if (layoutOperationRef.current || layoutLoading) return;
    const recovering = !!layoutError;
    if (
      !recovering &&
      hasUnsavedLayouts &&
      !window.confirm("רענון הסקיצות יחליף עריכות שטרם נשמרו. להמשיך?")
    )
      return;
    const version = ++layoutLoadVersionRef.current;
    setLayoutLoading(true);
    setLayoutError(null);
    setLayoutNotice(null);
    try {
      const rows = await fetchSavedLayouts(eventId);
      if (!layoutMountedRef.current || layoutLoadVersionRef.current !== version) return;
      setLayoutState((current) =>
        recovering
          ? mergeSeatingLayouts(current, rows, EMPTY_PLAN)
          : loadedSeatingLayouts(rows, EMPTY_PLAN),
      );
      if (recovering && layoutState.pendingSave)
        setLayoutNotice("החלופות נבדקו מול השרת. שינויים שלא נשמרו נשארו בטיוטות.");
      else if (recovering && hasUnsavedLayouts)
        setLayoutNotice("החלופות נטענו מחדש. הטיוטות המקומיות נשארו בעריכה.");
      setLayoutLoading(false);
      clearSelection();
    } catch {
      if (!layoutMountedRef.current || layoutLoadVersionRef.current !== version) return;
      setLayoutError("לא הצלחנו לרענן את הסקיצות. העריכות המקומיות לא הוחלפו.");
      setLayoutLoading(false);
    }
  }
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedObjectId, setSelectedObjectId] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<SeatingItemKey[]>([]);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const isMobile = useIsMobile();
  const mobilePanelRef = useRef<HTMLElement | null>(null);
  const pendingAssignmentFocus = useRef<string | null>(null);
  const pendingNoticeFocus = useRef<"details" | "guest" | null>(null);
  const [newObjectKind, setNewObjectKind] = useState<HallObject["kind"]>("dance_floor");
  const [viewport, setViewport] = useState<Viewport>(INITIAL_VIEW);
  const [snapEnabled, setSnapEnabled] = useState(false);
  const [printPaper, setPrintPaper] = useState<PrintPaper>("A4");
  const [printOrientation, setPrintOrientation] = useState<PrintOrientation>("landscape");
  const [printContent, setPrintContent] = useState<PrintContent>("both");
  const sheetRef = useRef<HTMLElement>(null);
  const exporting = useRef(false);
  const [preparingPdf, setPreparingPdf] = useState(false);
  const [pdfMessage, setPdfMessage] = useState("");
  const [previewPosition, setPreviewPosition] = useState<{
    targetId: string;
    x: number;
    y: number;
  } | null>(null);
  const [groupPreview, setGroupPreview] = useState<Record<string, { x: number; y: number }> | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [selectedGuestId, setSelectedGuestId] = useState("");
  const [selectedBulkGuestIds, setSelectedBulkGuestIds] = useState<string[]>([]);
  const [candidateMode, setCandidateMode] = useState<SeatingCandidateMode>("all");
  const [candidateCategory, setCandidateCategory] = useState("");
  const [candidateSide, setCandidateSide] = useState("");
  const [dragSearch, setDragSearch] = useState("");
  const [dropTarget, setDropTarget] = useState<{ tableId: string; valid: boolean } | null>(null);
  const [guestCount, setGuestCount] = useState(1);
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const [seatChoice, setSeatChoice] = useState<{
    tableId: string;
    capacity: number;
    number: string;
  } | null>(null);
  const canvasClipId = useId().replace(/:/g, "");
  const guestSource = useGuests(canViewGuests ? eventId : null, true);
  const memberSource = useGuestMembers(canViewGuests ? eventId : null);
  const rsvpSource = useRsvp(canViewRsvp ? eventId : null);
  const reloadGuests = guestSource.reload;
  const refreshMembers = memberSource.refresh;
  const [sourceRefreshFailed, setSourceRefreshFailed] = useState(false);
  const sourceRefreshPendingRef = useRef(false);
  const refreshSeatingSources = useCallback(async () => {
    if (!canViewGuests || sourceRefreshPendingRef.current) return;
    sourceRefreshPendingRef.current = true;
    setSourceRefreshFailed(false);
    try {
      const [guestResult] = await Promise.allSettled([reloadGuests(), refreshMembers()]);
      setSourceRefreshFailed(guestResult.status === "rejected" || !guestResult.value);
    } catch {
      setSourceRefreshFailed(true);
    } finally {
      sourceRefreshPendingRef.current = false;
    }
  }, [canViewGuests, reloadGuests, refreshMembers]);
  // Automatic refetch is managed by useRsvp. An explicit refresh should also fetch new replies.
  function refreshGuestsAndRsvp() {
    void refreshSeatingSources();
    if (canViewRsvp) void rsvpSource.refresh();
  }
  useEffect(() => {
    if (!canViewGuests) return;
    const refreshIfVisible = () => {
      if (!document.hidden) void refreshSeatingSources();
    };
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    const interval = window.setInterval(refreshIfVisible, 60_000);
    return () => {
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.clearInterval(interval);
    };
  }, [canViewGuests, refreshSeatingSources]);
  const dragRef = useRef<Drag | null>(null);
  const guestDragRef = useRef<{
    guestId: string;
    eventId: string;
    layoutId: string;
    candidateMode: SeatingCandidateMode;
    candidateValue: string;
  } | null>(null);
  const touchPointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchingRef = useRef(false);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const canvasDropRef = useRef<HTMLDivElement | null>(null);
  const plan = history.present;
  const backdrop = useSeatingBackground(eventId, currentDraft, layoutState.drafts, (next) => {
    if (!canEdit) return;
    const updated = { ...plan };
    if (next) updated.background = next;
    else delete updated.background;
    commit(updated);
    setLayoutNotice(null);
  });
  const { background, loading: backgroundLoading, error: backgroundError } = backdrop;
  const hall = hallForPlan(plan);
  const hallSize = hallCanvasSize(hall);
  const backgroundRect = background
    ? backgroundPlacement(
        background.imageWidth,
        background.imageHeight,
        hall,
        background.fit,
        background.scale,
      )
    : null;
  useEffect(() => {
    setViewport({ x: 0, y: 0, width: hallSize.width, height: hallSize.height });
  }, [hallSize.width, hallSize.height]);
  const selected = plan.tables.find((table) => table.id === selectedId) ?? null;
  const selectedNumber = selected?.number ?? null;
  const [tableNumberDraft, setTableNumberDraft] = useState("");
  useEffect(() => {
    setTableNumberDraft(selectedNumber === null ? "" : String(selectedNumber));
  }, [selectedId, selectedNumber]);
  const selectedZone = selected?.zone ?? "";
  const selectedNotes = selected?.notes ?? "";
  const [metadataDraft, setMetadataDraft] = useState({ zone: "", notes: "" });
  useEffect(() => {
    setMetadataDraft({ zone: selectedZone, notes: selectedNotes });
  }, [selectedId, selectedZone, selectedNotes]);
  const selectedDimensions = selected ? tableDimensions(selected) : null;
  const selectedWidth = selectedDimensions?.width ?? null;
  const selectedDepth = selectedDimensions?.height ?? null;
  const [dimensionDraft, setDimensionDraft] = useState({ width: "", depth: "" });
  useEffect(() => {
    if (selectedWidth === null || selectedDepth === null) {
      setDimensionDraft({ width: "", depth: "" });
      return;
    }
    const display = (canvasUnits: number) => String(hallDisplayLength(canvasUnits / 50, hall.unit));
    setDimensionDraft({
      width: display(selectedWidth),
      depth: display(selectedDepth),
    });
  }, [selectedId, selectedWidth, selectedDepth, hall.unit]);
  const seatDraft =
    selected && seatChoice?.tableId === selected.id && seatChoice.capacity === selected.capacity
      ? seatChoice.number
      : "";
  const selectedSeatNumber =
    selected &&
    seatDraft !== "" &&
    Number.isSafeInteger(Number(seatDraft)) &&
    Number(seatDraft) >= 1 &&
    Number(seatDraft) <= selected.capacity
      ? seatDraft
      : "";
  useEffect(() => {
    setSeatChoice(null);
  }, [selectedId, selected?.capacity]);
  const selectedObject = plan.objects.find((object) => object.id === selectedObjectId) ?? null;
  const detailTitle = selected
    ? seatingTableLabel(selected)
    : selectedObject?.label.trim() || "פרטי הסקיצה";
  const showMobileSheet = isMobile && mobileSheetOpen && !!(selected || selectedObject);
  useEffect(() => {
    if (!showMobileSheet) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusFrame = window.requestAnimationFrame(() => {
      const panel = mobilePanelRef.current;
      if (panel && !panel.contains(document.activeElement))
        panel.querySelector<HTMLElement>("[data-seating-sheet-close]")?.focus();
    });
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.body.style.overflow = previousOverflow;
      const reopenButton = document.querySelector<HTMLElement>("[data-seating-sheet-reopen]");
      if (reopenButton) reopenButton.focus();
      else if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [showMobileSheet]);
  useEffect(() => {
    const id = pendingAssignmentFocus.current;
    pendingAssignmentFocus.current = null;
    const notice = pendingNoticeFocus.current;
    pendingNoticeFocus.current = null;
    if (!id && !notice) return;
    const row = mobilePanelRef.current?.querySelector<HTMLElement>(
      id
        ? `[data-seating-assignment="${CSS.escape(id)}"]`
        : notice === "guest"
          ? "[data-seating-guest]"
          : "[data-seating-details]",
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
  }, [selectedKeys, plan.assignments]);
  const seated = useMemo(
    () =>
      new Map(
        plan.tables.map((table) => [
          table.id,
          plan.assignments
            .filter((item) => item.tableId === table.id)
            .reduce((sum, item) => sum + item.count, 0),
        ]),
      ),
    [plan],
  );
  const guestSizes = useMemo(
    () =>
      guestSource.allGuests.map((guest) => ({
        id: guest.id,
        groupSize: guest.group_size,
        memberIds:
          !memberSource.loading && !memberSource.error
            ? (memberSource.membersByGuest[guest.id] ?? []).map((member) => member.id)
            : undefined,
      })),
    [guestSource.allGuests, memberSource.loading, memberSource.error, memberSource.membersByGuest],
  );
  const guestDataReady =
    canViewGuests &&
    !guestSource.loading &&
    !guestSource.refreshing &&
    !guestSource.error &&
    !sourceRefreshFailed;
  const memberDataReady =
    guestDataReady &&
    !memberSource.loading &&
    !memberSource.error &&
    memberSource.loadedEventId === eventId;
  const seatingSummary = summarizeSeatingPlan(plan, guestDataReady ? guestSizes : null);
  const warnings = assessSeating(plan, guestSizes).filter(
    (warning) => guestDataReady || warning.kind !== "group_over_assigned",
  );
  const overlapWarnings = warnings.filter(
    (warning) =>
      warning.kind === "objects_overlap" ||
      warning.kind === "tables_overlap" ||
      warning.kind === "table_object_overlap",
  );
  const outOfBoundsTables = warnings.filter((warning) => warning.kind === "table_out_of_bounds");
  const assignedByGroup = useMemo(() => {
    const totals = new Map<string, number>();
    for (const assignment of plan.assignments)
      totals.set(assignment.guestId, (totals.get(assignment.guestId) ?? 0) + assignment.count);
    return totals;
  }, [plan.assignments]);
  const categoryOptions = useMemo(
    () =>
      Array.from(
        new Set(
          guestSource.allGuests
            .map((guest) => guest.group_category?.trim())
            .filter((value): value is string => !!value),
        ),
      ).sort((a, b) => a.localeCompare(b, "he")),
    [guestSource.allGuests],
  );
  const sideOptions = useMemo(
    () =>
      Array.from(
        new Set(
          guestSource.allGuests
            .map((guest) => guest.side)
            .filter((value): value is NonNullable<typeof value> => !!value),
        ),
      ),
    [guestSource.allGuests],
  );
  const requiresRsvp = candidateMode === "confirmed" || candidateMode === "awaiting";
  const rsvpReady =
    canViewRsvp &&
    guestDataReady &&
    rsvpSource.rowsVerified &&
    !rsvpSource.loading &&
    !rsvpSource.refreshing &&
    !rsvpSource.error &&
    !rsvpSource.rowsRefreshError;
  const rsvpReconciliation = reconcileSeatingRsvp(
    guestSizes,
    plan.assignments,
    rsvpReady ? rsvpSource.rows : null,
  );
  const conflictTargets = seatingConflictTargets(plan, rsvpReconciliation?.conflicts ?? []);
  const candidateValue =
    candidateMode === "category"
      ? candidateCategory
      : candidateMode === "side"
        ? candidateSide
        : "";
  const candidateGuests = useMemo(
    () =>
      requiresRsvp && !rsvpReady
        ? []
        : filterSeatingCandidates(
            guestSource.allGuests,
            plan.assignments,
            candidateMode,
            candidateValue,
            requiresRsvp ? rsvpSource.rows : undefined,
          ),
    [
      requiresRsvp,
      rsvpReady,
      guestSource.allGuests,
      plan.assignments,
      candidateMode,
      candidateValue,
      rsvpSource.rows,
    ],
  );
  const candidateResponses = useMemo(
    () => (requiresRsvp && rsvpReady ? indexSeatingRsvps(rsvpSource.rows) : undefined),
    [requiresRsvp, rsvpReady, rsvpSource.rows],
  );
  const candidateIds = useMemo(
    () => new Set(candidateGuests.map((guest) => guest.id)),
    [candidateGuests],
  );
  const dragCandidates = useMemo(() => {
    const query = dragSearch.trim().toLocaleLowerCase("he-IL");
    return candidateGuests.filter(
      (guest) =>
        (!query || guest.full_name.toLocaleLowerCase("he-IL").includes(query)) &&
        remainingSeatingCandidateCount(
          guest,
          assignedByGroup.get(guest.id) ?? 0,
          candidateMode,
          candidateResponses,
        ) > 0,
    );
  }, [candidateGuests, dragSearch, assignedByGroup, candidateMode, candidateResponses]);
  const selectedCandidateId = candidateIds.has(selectedGuestId) ? selectedGuestId : "";
  const bulkCandidates = candidateGuests.filter(
    (guest) =>
      remainingSeatingCandidateCount(
        guest,
        assignedByGroup.get(guest.id) ?? 0,
        candidateMode,
        candidateResponses,
      ) > 0,
  );
  const bulkCandidateIds = new Set(bulkCandidates.map((guest) => guest.id));
  const selectedBulkGuestIdSet = new Set(selectedBulkGuestIds);
  const bulkSelectionStale = selectedBulkGuestIds.some((id) => !bulkCandidateIds.has(id));
  const bulkPeopleCount = bulkCandidates
    .filter((guest) => selectedBulkGuestIdSet.has(guest.id))
    .reduce(
      (sum, guest) =>
        sum +
        remainingSeatingCandidateCount(
          guest,
          assignedByGroup.get(guest.id) ?? 0,
          candidateMode,
          candidateResponses,
        ),
      0,
    );
  const selectedCandidate = candidateGuests.find((guest) => guest.id === selectedCandidateId);
  const candidateRemaining = selectedCandidate
    ? remainingSeatingCandidateCount(
        selectedCandidate,
        assignedByGroup.get(selectedCandidate.id) ?? 0,
        candidateMode,
        candidateResponses,
      )
    : 0;
  const assignedMemberIds = useMemo(
    () => new Set(plan.assignments.map((row) => row.memberId)),
    [plan.assignments],
  );
  const availableMembers = useMemo(
    () =>
      memberSource.members.filter((member) => {
        const guest = guestSource.allGuests.find((item) => item.id === member.guest_id);
        return (
          !!guest &&
          candidateIds.has(guest.id) &&
          !assignedMemberIds.has(member.id) &&
          remainingSeatingCandidateCount(
            guest,
            assignedByGroup.get(guest.id) ?? 0,
            candidateMode,
            candidateResponses,
          ) > 0
        );
      }),
    [
      memberSource.members,
      guestSource.allGuests,
      candidateIds,
      assignedMemberIds,
      assignedByGroup,
      candidateMode,
      candidateResponses,
    ],
  );
  const selectedCandidateMemberId = availableMembers.some(
    (member) => member.id === selectedMemberId,
  )
    ? selectedMemberId
    : "";
  const missingRsvpCount = candidateResponses
    ? guestSource.allGuests.filter((guest) => !candidateResponses.has(guest.id)).length
    : 0;
  const selectedAssignments = selected
    ? plan.assignments.filter((item) => item.tableId === selected.id)
    : [];
  const reservedSeats = new Set(selectedAssignments.map((item) => item.seatNumber));
  const guestNames = useMemo(
    () => Object.fromEntries(guestSource.allGuests.map((guest) => [guest.id, guest.full_name])),
    [guestSource.allGuests],
  );
  const memberNames = useMemo(
    () =>
      Object.fromEntries(
        memberSource.members.map((member) => [member.id, member.full_name?.trim() ?? ""]),
      ),
    [memberSource.members],
  );
  const printUnavailable =
    plan.assignments.length > 0 &&
    (!guestDataReady ||
      plan.assignments.some((assignment) => !guestNames[assignment.guestId]) ||
      (plan.assignments.some((assignment) => !!assignment.memberId) &&
        (!memberDataReady ||
          plan.assignments.some(
            (assignment) => assignment.memberId && !memberNames[assignment.memberId],
          ))));
  const printBlock =
    layoutLoading || layoutSaving
      ? "אפשר להדפיס בסיום הטעינה והשמירה."
      : layoutError && currentDraft.version === null && !hasUnsavedLayouts
        ? "לא נטענה סקיצה להדפסה. נסו לטעון מחדש."
        : printContent !== "map" && printUnavailable
          ? "לא ניתן להדפיס רשימות לפני שנתוני השיבוצים והשמות נטענו"
          : printContent !== "list" && backdrop.hasImage && !background
            ? "יש לטעון את תמונת הרקע לפני ההדפסה."
            : null;
  const printVersion =
    currentDraft.version === null
      ? "טיוטה מקומית"
      : hasUnsavedLayouts && layoutIsDirty(currentDraft)
        ? `שינויים שלא נשמרו · על בסיס גרסה ${currentDraft.version}`
        : `גרסה שמורה ${currentDraft.version}`;

  async function downloadPdf() {
    const sheet = sheetRef.current;
    if (printBlock || !sheet || exporting.current) return;
    exporting.current = true;
    setPreparingPdf(true);
    setPdfMessage("");
    try {
      // Use only the disclosure-limited print view. Recheck it before releasing the file.
      const snapshot = sheet.cloneNode(true) as HTMLElement;
      const { seatingPdf } = await import("@/lib/seating-pdf");
      const file = await seatingPdf(snapshot, printPaper, printOrientation);
      if (sheetRef.current !== sheet || !sheet.isEqualNode(snapshot)) {
        setPdfMessage("נתוני הסקיצה או אפשרויות הייצוא השתנו. הורידו את הקובץ מחדש.");
        return;
      }
      const url = URL.createObjectURL(file);
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const link = document.createElement("a");
      link.href = url;
      link.download = "seating-plan.pdf";
      link.click();
    } catch {
      setPdfMessage("לא ניתן להכין את הקובץ. נסו שוב או שמרו כ־PDF דרך חלון ההדפסה.");
    } finally {
      exporting.current = false;
      setPreparingPdf(false);
    }
  }

  function commit(next: SeatingPlan) {
    if (!canEdit || next === history.present) return;
    setHistory((current) => ({
      past: [...current.past, current.present].slice(-50),
      present: next,
      future: [],
    }));
    setError(null);
  }

  function selectItem(key: SeatingItemKey, additive = false) {
    const next = additive
      ? selectedKeys.includes(key)
        ? selectedKeys.filter((item) => item !== key)
        : [...selectedKeys, key]
      : [key];
    setSelectedKeys(next);
    const primary = next.at(-1);
    setSelectedId(primary?.startsWith("table:") ? primary.slice(6) : null);
    setSelectedObjectId(primary?.startsWith("object:") ? primary.slice(7) : null);
  }

  function clearSelection() {
    setSelectedKeys([]);
    setSelectedId(null);
    setSelectedObjectId(null);
    setMobileSheetOpen(false);
    setGroupPreview(null);
    setSelectedGuestId("");
    setGuestCount(1);
    setSelectedMemberId("");
    setSelectedBulkGuestIds([]);
  }

  function inspectNoticeItem(key: SeatingItemKey, assignmentId?: string) {
    pendingAssignmentFocus.current = assignmentId ?? null;
    pendingNoticeFocus.current = "details";
    selectItem(key);
    if (isMobile) setMobileSheetOpen(true);
  }

  function prepareReviewAssignment(
    tableId: string,
    guestId: string,
    count: number,
    mode: "confirmed" | "unassigned",
  ) {
    if (
      !canEdit ||
      !guestDataReady ||
      currentDraft.conflict ||
      (mode === "confirmed" && !rsvpReady)
    )
      return;
    setCandidateMode(mode);
    setSelectedGuestId(guestId);
    setGuestCount(count);
    setSelectedMemberId("");
    setSelectedBulkGuestIds([]);
    setDragSearch("");
    selectItem(`table:${tableId}`);
    pendingNoticeFocus.current = "guest";
    if (isMobile) setMobileSheetOpen(true);
  }

  function onMobileSheetKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (!showMobileSheet) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      setMobileSheetOpen(false);
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function alignSelection(mode: SeatingAlignment) {
    if (!canEdit) return;
    try {
      commit(alignSeatingItems(plan, selectedKeys, mode, snapEnabled));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "לא ניתן ליישר את הבחירה");
    }
  }

  function moveSelection(dx: number, dy: number) {
    if (!canEdit) return;
    try {
      commit(translateSeatingItems(plan, selectedKeys, dx, dy, snapEnabled));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "לא ניתן להזיז את הבחירה");
    }
  }

  function editSelected(patch: Partial<Omit<SeatingTable, "id" | "number">>) {
    if (!selected || selected.locked || !canEdit) return;
    commit({
      ...plan,
      tables: plan.tables.map((table) =>
        table.id === selected.id ? { ...table, ...patch } : table,
      ),
    });
  }

  function saveTableNumber() {
    if (!selected || selected.locked || !canEdit) return;
    const number = Number(tableNumberDraft);
    try {
      commit(changeSeatingTableNumber(plan, selected.id, number));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "מספר שולחן לא תקין");
      setTableNumberDraft(String(selected.number));
    }
  }

  function saveTableDimension(field: "width" | "depth") {
    if (!selected || selected.locked || !canEdit) return;
    const displayValue = Number(dimensionDraft[field]);
    const dimensions = tableDimensions(selected);
    const storedDisplay = hallDisplayLength(
      (field === "width" ? dimensions.width : dimensions.height) / 50,
      hall.unit,
    );
    if (dimensionDraft[field].trim() !== "" && displayValue === storedDisplay) return;
    const widthMeters =
      field === "width" ? hallMetersFromDisplay(displayValue, hall.unit) : dimensions.width / 50;
    const depthMeters =
      field === "depth"
        ? hallMetersFromDisplay(displayValue, hall.unit)
        : selected.shape === "rectangle"
          ? dimensions.height / 50
          : widthMeters;
    try {
      commit(changeTableDimensions(plan, selected.id, widthMeters, depthMeters));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "מידות שולחן לא תקינות");
      const display = (canvasUnits: number) =>
        String(hallDisplayLength(canvasUnits / 50, hall.unit));
      setDimensionDraft({ width: display(dimensions.width), depth: display(dimensions.height) });
    }
  }

  function saveTableMetadata() {
    if (!selected || selected.locked || !canEdit) return;
    try {
      commit(changeTableMetadata(plan, selected.id, metadataDraft));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "פרטי שולחן לא תקינים");
      setMetadataDraft({ zone: selectedZone, notes: selectedNotes });
    }
  }

  function placeTable(table: SeatingTable, x: number, y: number) {
    return snapEnabled
      ? snapTablePosition(table, x, y, hall)
      : clampTablePosition(table, x, y, hall);
  }

  function placeObject(x: number, y: number) {
    const point = snapEnabled ? snapHallPoint(x, y) : { x, y };
    return {
      x: Math.max(0, Math.min(hallSize.width, point.x)),
      y: Math.max(0, Math.min(hallSize.height, point.y)),
    };
  }

  function addTable(shape: SeatingTable["shape"]) {
    if (!canEdit) return;
    const id = newSecureUuid();
    let number: number;
    try {
      number = nextSeatingTableNumber(plan.tables);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "לא ניתן להקצות מספר שולחן");
      return;
    }
    const table: SeatingTable = {
      id,
      number,
      name: "",
      shape,
      capacity: 10,
      x: viewport.x + viewport.width / 2,
      y: viewport.y + viewport.height / 2,
      rotation: 0,
      locked: false,
      widthMeters: shape === "rectangle" ? 2.6 : 1.92,
      depthMeters: shape === "rectangle" ? 1.68 : 1.92,
    };
    try {
      const position = findVacantTablePosition(plan, table, table, snapEnabled);
      commit({ ...plan, tables: [...plan.tables, { ...table, ...position }] });
      selectItem(`table:${id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "לא ניתן להוסיף שולחן לאולם הזה");
    }
  }

  function moveSelected(dx: number, dy: number) {
    if (!selected || selected.locked) return;
    try {
      editSelected(placeTable(selected, selected.x + dx, selected.y + dy));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "לא ניתן להזיז את השולחן");
    }
  }

  function onPointerDownTable(event: React.PointerEvent<SVGGElement>, table: SeatingTable) {
    event.stopPropagation();
    if (pinchingRef.current) return;
    const key = `table:${table.id}` as const;
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      canEdit &&
      !table.locked &&
      selectedKeys.length > 1 &&
      selectedKeys.includes(key)
    ) {
      dragRef.current = {
        kind: "group",
        pointerId: event.pointerId,
        targetKey: key,
        keys: selectedKeys,
        startX: event.clientX,
        startY: event.clientY,
        view: viewport,
        moved: false,
        nextPlan: null,
      };
      svgRef.current?.setPointerCapture(event.pointerId);
      return;
    }
    selectItem(key, event.ctrlKey || event.metaKey);
    if (event.ctrlKey || event.metaKey) return;
    if (!canEdit || table.locked) {
      if (isMobile) setMobileSheetOpen(true);
      return;
    }
    try {
      clampTablePosition(table, table.x, table.y, hall);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "השולחן אינו מתאים למידות האולם");
      if (isMobile) setMobileSheetOpen(true);
      return;
    }
    dragRef.current = {
      kind: "table",
      pointerId: event.pointerId,
      targetId: table.id,
      startX: event.clientX,
      startY: event.clientY,
      x: table.x,
      y: table.y,
      currentX: table.x,
      currentY: table.y,
      moved: false,
      view: viewport,
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  }

  function onPointerDownObject(event: React.PointerEvent<SVGGElement>, object: HallObject) {
    event.stopPropagation();
    if (pinchingRef.current) return;
    const key = `object:${object.id}` as const;
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      canEdit &&
      !object.locked &&
      selectedKeys.length > 1 &&
      selectedKeys.includes(key)
    ) {
      dragRef.current = {
        kind: "group",
        pointerId: event.pointerId,
        targetKey: key,
        keys: selectedKeys,
        startX: event.clientX,
        startY: event.clientY,
        view: viewport,
        moved: false,
        nextPlan: null,
      };
      svgRef.current?.setPointerCapture(event.pointerId);
      return;
    }
    selectItem(key, event.ctrlKey || event.metaKey);
    if (event.ctrlKey || event.metaKey) return;
    if (!canEdit || object.locked) {
      if (isMobile) setMobileSheetOpen(true);
      return;
    }
    dragRef.current = {
      kind: "object",
      pointerId: event.pointerId,
      targetId: object.id,
      startX: event.clientX,
      startY: event.clientY,
      x: object.x,
      y: object.y,
      currentX: object.x,
      currentY: object.y,
      moved: false,
      view: viewport,
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (event.pointerType === "touch" && touchPointersRef.current.has(event.pointerId)) {
      const pointers = touchPointersRef.current;
      const before = [...pointers.values()];
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinchingRef.current) {
        if (pointers.size === 2 && rect) {
          const after = [...pointers.values()];
          setViewport((current) =>
            pinchSeatingViewport(current, rect, [before[0], before[1]], [after[0], after[1]], hall),
          );
        }
        return;
      }
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !rect) return;
    const dx = ((event.clientX - drag.startX) / rect.width) * drag.view.width;
    const dy = ((event.clientY - drag.startY) / rect.height) * drag.view.height;
    if (drag.kind === "pan") {
      setViewport({ ...drag.view, x: drag.view.x - dx, y: drag.view.y - dy });
      return;
    }
    if (!drag.moved) {
      // Decide once in screen pixels, before zoom or snapping can turn a tap into an edit.
      const threshold =
        event.pointerType === "touch" || isMobile ? 6 : drag.kind === "group" ? 3 : 0;
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < threshold) return;
      drag.moved = true;
    }
    if (drag.kind === "group") {
      try {
        const next = translateSeatingItems(plan, drag.keys, dx, dy, snapEnabled);
        drag.nextPlan = next;
        setGroupPreview(
          Object.fromEntries([
            ...next.tables.map((item) => [`table:${item.id}`, { x: item.x, y: item.y }]),
            ...next.objects.map((item) => [`object:${item.id}`, { x: item.x, y: item.y }]),
          ]),
        );
        setError(null);
      } catch (reason) {
        drag.nextPlan = null;
        setGroupPreview(null);
        setError(reason instanceof Error ? reason.message : "לא ניתן להזיז את הבחירה");
      }
    } else {
      const table =
        drag.kind === "table" ? plan.tables.find((item) => item.id === drag.targetId) : null;
      if (drag.kind === "table" && !table) return;
      let position;
      try {
        position = table
          ? placeTable(table, drag.x + dx, drag.y + dy)
          : placeObject(drag.x + dx, drag.y + dy);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "לא ניתן להזיז את השולחן");
        return;
      }
      drag.currentX = position.x;
      drag.currentY = position.y;
      setPreviewPosition({ targetId: drag.targetId, x: drag.currentX, y: drag.currentY });
    }
  }

  function onPointerEnd(event: React.PointerEvent<SVGSVGElement>, cancelled = false) {
    if (event.pointerType === "touch") {
      touchPointersRef.current.delete(event.pointerId);
      if (pinchingRef.current) {
        if (touchPointersRef.current.size === 0) pinchingRef.current = false;
        if (svgRef.current?.hasPointerCapture(event.pointerId))
          svgRef.current.releasePointerCapture(event.pointerId);
        return;
      }
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (cancelled) {
      dragRef.current = null;
      setPreviewPosition(null);
      setGroupPreview(null);
      if (svgRef.current?.hasPointerCapture(event.pointerId))
        svgRef.current.releasePointerCapture(event.pointerId);
      return;
    }
    if (drag.kind === "group") {
      if (drag.nextPlan && drag.nextPlan !== plan) commit(drag.nextPlan);
      else if (!drag.moved) {
        selectItem(drag.targetKey);
        if (isMobile) setMobileSheetOpen(true);
      }
    } else if (drag.kind === "table") {
      if (isMobile && !drag.moved) setMobileSheetOpen(true);
      const table = plan.tables.find((item) => item.id === drag.targetId);
      if (table && (table.x !== drag.currentX || table.y !== drag.currentY)) {
        commit({
          ...plan,
          tables: plan.tables.map((item) =>
            item.id === drag.targetId ? { ...item, x: drag.currentX, y: drag.currentY } : item,
          ),
        });
      }
    } else if (drag.kind === "object") {
      if (isMobile && !drag.moved) setMobileSheetOpen(true);
      const object = plan.objects.find((item) => item.id === drag.targetId);
      if (object && (object.x !== drag.currentX || object.y !== drag.currentY)) {
        commit({
          ...plan,
          objects: plan.objects.map((item) =>
            item.id === drag.targetId ? { ...item, x: drag.currentX, y: drag.currentY } : item,
          ),
        });
      }
    }
    dragRef.current = null;
    setPreviewPosition(null);
    setGroupPreview(null);
    if (svgRef.current?.hasPointerCapture(event.pointerId))
      svgRef.current.releasePointerCapture(event.pointerId);
  }

  function zoom(factor: number) {
    setViewport((current) => {
      const width = Math.max(
        hallSize.width / 4,
        Math.min(hallSize.width * 1.6, current.width * factor),
      );
      const height = width * (hallSize.height / hallSize.width);
      return {
        x: current.x + (current.width - width) / 2,
        y: current.y + (current.height - height) / 2,
        width,
        height,
      };
    });
  }

  function addObject(kind: HallObject["kind"]) {
    if (!canEdit) return;
    const id = newSecureUuid();
    const label = OBJECT_KINDS.find((item) => item.value === kind)?.label ?? "אובייקט";
    const object: HallObject = {
      id,
      kind,
      label,
      ...placeObject(viewport.x + viewport.width / 2 - 55, viewport.y + viewport.height / 2 - 35),
      width: 110,
      height: 70,
      rotation: 0,
      locked: false,
    };
    commit({ ...plan, objects: [...plan.objects, object] });
    selectItem(`object:${id}`);
  }

  function editObject(patch: Partial<HallObject>) {
    if (!selectedObject || selectedObject.locked || !canEdit) return;
    if (
      (patch.width !== undefined && (!Number.isFinite(patch.width) || patch.width <= 0)) ||
      (patch.height !== undefined && (!Number.isFinite(patch.height) || patch.height <= 0)) ||
      (patch.x !== undefined && !Number.isFinite(patch.x)) ||
      (patch.y !== undefined && !Number.isFinite(patch.y))
    ) {
      setError("יש להזין מיקום ומידות תקינים");
      return;
    }
    commit({
      ...plan,
      objects: plan.objects.map((item) =>
        item.id === selectedObject.id ? { ...item, ...patch } : item,
      ),
    });
  }

  function moveSelectedObject(dx: number, dy: number) {
    if (!selectedObject || selectedObject.locked || !canEdit) return;
    editObject(placeObject(selectedObject.x + dx, selectedObject.y + dy));
  }

  function createLayout(copyCurrent: boolean) {
    if (!canEdit) return;
    guestDragRef.current = null;
    setDropTarget(null);
    if (canvasDropRef.current) canvasDropRef.current.style.pointerEvents = "none";
    const id = newSecureUuid();
    const number = layoutState.drafts.length + 1;
    const source: SeatingPlan = copyCurrent
      ? plan
      : { tables: [], objects: [], assignments: [], hall };
    setLayoutState((current) => ({
      ...current,
      drafts: [
        ...current.drafts,
        {
          id,
          name: copyCurrent ? `${currentDraft.name} עותק` : `סקיצה ${number}`,
          version: null,
          savedSnapshot: null,
          history: { past: [], present: source, future: [] },
        },
      ],
      selectedId: id,
    }));
    clearSelection();
    setViewport(fitViewport(hall));
  }

  function selectLayout(id: string) {
    const draft = layoutState.drafts.find((item) => item.id === id);
    if (!draft) return;
    guestDragRef.current = null;
    setDropTarget(null);
    if (canvasDropRef.current) canvasDropRef.current.style.pointerEvents = "none";
    setLayoutState((current) => ({ ...current, selectedId: id }));
    clearSelection();
    setViewport(fitViewport(hallForPlan(draft.history.present)));
  }

  async function saveCurrentLayout(activate = false) {
    if (!canEdit || layoutOperationRef.current) return;
    const draft = currentDraft;
    const name = draft.name.trim();
    if (!name || name.length > 120) {
      setLayoutNotice("שם הסקיצה חייב להכיל 1 עד 120 תווים.");
      return;
    }
    if (draft.conflict) return;
    const loadVersion = layoutLoadVersionRef.current;
    layoutOperationRef.current = true;
    setLayoutSaving(true);
    setLayoutNotice(null);
    try {
      const active = () => layoutMountedRef.current && layoutLoadVersionRef.current === loadVersion;
      try {
        await backdrop.prepareUpload(active);
      } catch {
        if (active())
          setLayoutNotice(
            "לא הצלחנו לאמת את העלאת תמונת הרקע. הסקיצה לא נשמרה. הטיוטה כאן ואפשר לנסות שוב.",
          );
        return;
      }
      if (!active()) return;
      // The server elects the first layout under its event lock. A browser that
      // loaded an empty event must never deactivate a newer plan during a plain save.
      const nextVersion = (draft.version ?? 0) + 1;
      let acknowledged = false;
      let failure: unknown;
      try {
        const { data, error: saveError } = await withRequestDeadline((signal) =>
          supabase
            .rpc("save_seating_layout", {
              _event_id: eventId,
              _layout_id: draft.id,
              // SQL accepts NULL for a new client-generated layout; generated RPC types omit that nullability.
              _expected_version: draft.version as number,
              _name: name,
              _plan: JSON.parse(
                JSON.stringify({
                  ...draft.history.present,
                  tables: draft.history.present.tables.map((table) => ({
                    ...table,
                    seatsBySide: table.seatsBySide ?? null,
                  })),
                  background: draft.history.present.background ?? null,
                }),
              ) as Json,
              _activate: activate,
            })
            .abortSignal(signal),
        );
        if (saveError) throw saveError;
        const saved = parseSeatingSave(data);
        acknowledged = saved.id === draft.id && saved.version === nextVersion;
      } catch (cause) {
        failure = cause;
      }
      if (!active()) return;
      const rejected = seatingWriteMessage(
        failure,
        "שמירת הסקיצה לא אומתה. הטיוטה נשארה כאן. נסו שוב או רעננו את החלופות.",
      );
      if (isSeatingKnownRejection(failure) && !isSeatingVersionConflict(failure)) {
        setLayoutNotice(rejected);
        return;
      }

      let rows: SavedSeatingLayout[] | null = null;
      try {
        rows = await fetchSavedLayouts(eventId);
      } catch {
        // Do not replay writes. Keep an unacknowledged draft on its original revision.
      }
      if (!active()) return;
      if (!rows && !acknowledged) {
        setLayoutState((current) => ({
          ...current,
          pendingSave: { eventId, layoutId: draft.id, activate },
        }));
        setLayoutError(
          "שמירת הסקיצה לא אומתה. רעננו את החלופות כדי לבדוק מה נשמר. הטיוטות יישארו כאן.",
        );
        return;
      }

      const savedRow = rows?.find((row) => row.id === draft.id);
      if (rows && (!savedRow || !matchesLayoutWrite(savedRow, eventId, draft, activate))) {
        if (!acknowledged && (savedRow?.version ?? null) === draft.version) {
          setLayoutNotice(rejected);
          return;
        }
        // A different editor may have written between our commit and this read.
        // Never turn their version into permission to overwrite the newer content.
        setLayoutState((current) =>
          mergeSeatingLayouts(
            {
              ...current,
              drafts: current.drafts.map((row) =>
                row.id === draft.id ? { ...row, conflict: true } : row,
              ),
            },
            rows,
            EMPTY_PLAN,
          ),
        );
        return;
      }

      const savedSnapshot = snapshotSeatingLayout(name, draft.history.present);
      setLayoutState((current) => {
        const updated: LayoutState = {
          ...current,
          activeId: rows ? current.activeId : null,
          drafts: current.drafts.map((row) =>
            row.id === draft.id ? { ...row, name, version: nextVersion, savedSnapshot } : row,
          ),
        };
        return rows ? mergeSeatingLayouts(updated, rows, EMPTY_PLAN) : updated;
      });
      if (!rows) {
        setLayoutError("הסקיצה נשמרה, אך מצב החלופות לא אומת מחדש. רעננו לפני עריכה נוספת.");
      } else if (!acknowledged) {
        setLayoutNotice("השמירה אומתה מול הסקיצה בשרת לאחר אובדן התשובה.");
      } else {
        setLayoutNotice(
          backdrop.localFile
            ? "הסקיצה נשמרה. התמונה שבתצוגה המקדימה נשארה במכשיר בלבד."
            : "הסקיצה נשמרה בסביבת העבודה.",
        );
      }
    } finally {
      layoutOperationRef.current = false;
      if (layoutMountedRef.current) setLayoutSaving(false);
    }
  }

  async function activateCurrentLayout() {
    if (
      !canEdit ||
      currentDraft.conflict ||
      layoutOperationRef.current ||
      layoutState.activeId === currentDraft.id
    )
      return;
    const expectedVersion = currentDraft.version;
    if (expectedVersion === null || layoutIsDirty(currentDraft)) {
      await saveCurrentLayout(true);
      return;
    }
    const draft = currentDraft;
    const loadVersion = layoutLoadVersionRef.current;
    layoutOperationRef.current = true;
    setLayoutSaving(true);
    setLayoutNotice(null);
    try {
      const { data, error: activationError } = await withRequestDeadline((signal) =>
        supabase
          .rpc("activate_seating_layout", {
            _layout_id: draft.id,
            _expected_version: expectedVersion,
          })
          .abortSignal(signal),
      );
      if (activationError) throw activationError;
      if (data !== true) throw new Error("Activation not confirmed");
      const rows = await fetchSavedLayouts(eventId);
      if (!layoutMountedRef.current || layoutLoadVersionRef.current !== loadVersion) return;
      if (!rows.some((row) => row.id === draft.id && row.isActive))
        throw new Error("Activation not visible after refresh");
      setLayoutState((current) => mergeSeatingLayouts(current, rows, EMPTY_PLAN));
      setLayoutNotice("החלופה הפעילה עודכנה.");
    } catch (cause) {
      if (layoutMountedRef.current && layoutLoadVersionRef.current === loadVersion) {
        if (!isSeatingKnownRejection(cause))
          setLayoutError("לא הצלחנו לאמת איזו חלופה פעילה. רעננו את הסקיצות לפני עריכה נוספת.");
        setLayoutNotice(seatingWriteMessage(cause, "ההפעלה לא אומתה; הטיוטות המקומיות נשמרו."));
      }
    } finally {
      layoutOperationRef.current = false;
      if (layoutMountedRef.current) setLayoutSaving(false);
    }
  }

  async function deleteCurrentLayout() {
    if (
      !canEdit ||
      currentDraft.conflict ||
      layoutOperationRef.current ||
      layoutState.drafts.length <= 1
    )
      return;
    const draft = currentDraft;
    if (!window.confirm(`למחוק את החלופה ״${draft.name}״? המחיקה קבועה ולא ניתן לשחזר אותה.`))
      return;
    const expectedVersion = draft.version;
    if (expectedVersion === null) {
      setLayoutState((current) => {
        const drafts = current.drafts.filter((row) => row.id !== draft.id);
        const selectedId = drafts[0].id;
        return { drafts, selectedId, activeId: current.activeId };
      });
      clearSelection();
      setLayoutNotice("החלופה המקומית הושלכה.");
      return;
    }
    const loadVersion = layoutLoadVersionRef.current;
    layoutOperationRef.current = true;
    setLayoutSaving(true);
    setLayoutNotice(null);
    try {
      const { data, error: deleteError } = await withRequestDeadline((signal) =>
        supabase
          .rpc("delete_seating_layout", {
            _layout_id: draft.id,
            _expected_version: expectedVersion,
          })
          .abortSignal(signal),
      );
      if (deleteError) throw deleteError;
      if (data !== true) throw new Error("Deletion not confirmed");
      const rows = await fetchSavedLayouts(eventId);
      if (!layoutMountedRef.current || layoutLoadVersionRef.current !== loadVersion) return;
      if (rows.some((row) => row.id === draft.id)) throw new Error("Deleted layout still present");
      setLayoutState((current) =>
        mergeSeatingLayouts(
          { ...current, drafts: current.drafts.filter((row) => row.id !== draft.id) },
          rows,
          EMPTY_PLAN,
        ),
      );
      clearSelection();
      setLayoutNotice("החלופה נמחקה מהאירוע.");
    } catch (cause) {
      if (layoutMountedRef.current && layoutLoadVersionRef.current === loadVersion) {
        if (!isSeatingKnownRejection(cause))
          setLayoutError("מצב החלופות אינו מאומת. רעננו את הסקיצות לפני עריכה נוספת.");
        setLayoutNotice(seatingWriteMessage(cause, "המחיקה לא אומתה; הטיוטות המקומיות נשמרו."));
      }
    } finally {
      layoutOperationRef.current = false;
      if (layoutMountedRef.current) setLayoutSaving(false);
    }
  }

  function startGuestDrag(event: React.DragEvent<HTMLButtonElement>, guestId: string) {
    const guest = candidateGuests.find((item) => item.id === guestId);
    const remaining = guest
      ? remainingSeatingCandidateCount(
          guest,
          assignedByGroup.get(guest.id) ?? 0,
          candidateMode,
          candidateResponses,
        )
      : 0;
    if (!canEdit || !guestDataReady || !guest || remaining < 1) {
      event.preventDefault();
      return;
    }
    guestDragRef.current = {
      guestId,
      eventId,
      layoutId: layoutState.selectedId,
      candidateMode,
      candidateValue,
    };
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", "wedding-seating-group");
    if (canvasDropRef.current) canvasDropRef.current.style.pointerEvents = "auto";
  }

  function dragOverTable(event: React.DragEvent<HTMLDivElement>, table: SeatingTable) {
    const dragged = guestDragRef.current;
    if (
      !dragged ||
      dragged.eventId !== eventId ||
      dragged.layoutId !== layoutState.selectedId ||
      dragged.candidateMode !== candidateMode ||
      dragged.candidateValue !== candidateValue ||
      !canEdit ||
      !guestDataReady
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    const guest = candidateGuests.find((item) => item.id === dragged.guestId);
    let valid = false;
    if (guest && !table.locked) {
      try {
        const count = remainingSeatingCandidateCount(
          guest,
          assignedByGroup.get(guest.id) ?? 0,
          candidateMode,
          candidateResponses,
        );
        valid = count > 0 && (seated.get(table.id) ?? 0) + count <= table.capacity;
      } catch {
        valid = false;
      }
    }
    setDropTarget((current) =>
      current?.tableId === table.id && current.valid === valid
        ? current
        : { tableId: table.id, valid },
    );
  }

  function tableAtDropPoint(clientX: number, clientY: number): SeatingTable | null {
    for (const element of document.elementsFromPoint(clientX, clientY)) {
      const tableElement = element.closest("[data-seating-table-id]");
      if (!tableElement || !svgRef.current?.contains(tableElement)) continue;
      const tableId = tableElement.getAttribute("data-seating-table-id");
      return plan.tables.find((table) => table.id === tableId) ?? null;
    }
    return null;
  }

  function dragOverCanvas(event: React.DragEvent<HTMLDivElement>) {
    if (!guestDragRef.current) return;
    event.preventDefault();
    const table = tableAtDropPoint(event.clientX, event.clientY);
    if (table) dragOverTable(event, table);
    else {
      event.dataTransfer.dropEffect = "none";
      setDropTarget(null);
    }
  }

  function dropGuestOnCanvas(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    try {
      const table = tableAtDropPoint(event.clientX, event.clientY);
      if (table) dropGuestOnTable(event, table.id);
      else {
        guestDragRef.current = null;
        setDropTarget(null);
        setError("שחררו את קבוצת ההזמנה על שולחן בסקיצה");
      }
    } finally {
      event.currentTarget.style.pointerEvents = "none";
    }
  }

  function dropGuestOnTable(event: React.DragEvent<HTMLDivElement>, tableId: string) {
    event.preventDefault();
    event.stopPropagation();
    const dragged = guestDragRef.current;
    guestDragRef.current = null;
    setDropTarget(null);
    if (
      !dragged ||
      dragged.eventId !== eventId ||
      dragged.layoutId !== layoutState.selectedId ||
      dragged.candidateMode !== candidateMode ||
      dragged.candidateValue !== candidateValue
    )
      return;
    if (!canEdit || !guestDataReady) {
      setError("רשימת המוזמנים או הרשאת העריכה אינה זמינה כרגע");
      return;
    }
    const guest = candidateGuests.find((item) => item.id === dragged.guestId);
    if (!guest) {
      setError("קבוצת ההזמנה כבר אינה זמינה במסנן הנוכחי");
      return;
    }
    const count = remainingSeatingCandidateCount(
      guest,
      assignedByGroup.get(guest.id) ?? 0,
      candidateMode,
      candidateResponses,
    );
    try {
      assertSeatingCandidateCount(
        guest,
        assignedByGroup.get(guest.id) ?? 0,
        count,
        candidateMode,
        candidateResponses,
      );
      commit(
        addSeatingAssignment(plan, guestSizes, {
          id: newSecureUuid(),
          tableId,
          guestId: guest.id,
          memberId: null,
          count,
          seatNumber: null,
        }),
      );
      selectItem(`table:${tableId}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "השיבוץ בגרירה נכשל");
    }
  }

  function assignGuest() {
    if (!canEdit || !guestDataReady || !selected || selected.locked) return;
    const guest = candidateGuests.find((item) => item.id === selectedCandidateId);
    if (!guest) {
      setError("בחרו קבוצת הזמנה לשיבוץ");
      return;
    }
    try {
      assertSeatingCandidateCount(
        guest,
        assignedByGroup.get(guest.id) ?? 0,
        guestCount,
        candidateMode,
        candidateResponses,
      );
      const next = addSeatingAssignment(plan, guestSizes, {
        id: newSecureUuid(),
        tableId: selected.id,
        guestId: guest.id,
        memberId: null,
        count: guestCount,
        seatNumber: null,
      });
      commit(next);
      if (guestCount >= candidateRemaining) setSelectedGuestId("");
      setGuestCount(1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "השיבוץ נכשל");
    }
  }

  function assignSelectedGroups() {
    if (
      !canEdit ||
      !guestDataReady ||
      !selected ||
      selected.locked ||
      selectedBulkGuestIds.length === 0
    )
      return;
    try {
      const next = addSeatingCandidateGroups(
        plan,
        guestSource.allGuests,
        selectedBulkGuestIds,
        selected.id,
        candidateMode,
        candidateValue,
        requiresRsvp ? (rsvpReady ? rsvpSource.rows : undefined) : undefined,
        () => newSecureUuid(),
      );
      commit(next);
      setSelectedBulkGuestIds([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "שיבוץ הקבוצות נכשל");
    }
  }

  function assignNamedMember() {
    if (!canEdit || !memberDataReady || !selected || selected.locked) return;
    const member = availableMembers.find((item) => item.id === selectedCandidateMemberId);
    const memberGuest = guestSource.allGuests.find((guest) => guest.id === member?.guest_id);
    if (!member || !memberGuest) {
      setError("בחרו משתתף מקבוצת הזמנה קיימת");
      return;
    }
    if (seatDraft !== "" && selectedSeatNumber === "") {
      setError("מספר המושב חייב להיות מספר שלם בין 1 לקיבולת השולחן");
      return;
    }
    try {
      assertSeatingCandidateCount(
        memberGuest,
        assignedByGroup.get(memberGuest.id) ?? 0,
        1,
        candidateMode,
        candidateResponses,
      );
      const next = addSeatingAssignment(plan, guestSizes, {
        id: newSecureUuid(),
        tableId: selected.id,
        guestId: member.guest_id,
        memberId: member.id,
        count: 1,
        seatNumber: selectedSeatNumber ? Number(selectedSeatNumber) : null,
      });
      commit(next);
      setSelectedMemberId("");
      setSeatChoice(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "שיבוץ המשתתף נכשל");
    }
  }

  function changePlaceMember(assignment: SeatingAssignment, memberId: string | null) {
    if (
      !canEdit ||
      !memberDataReady ||
      !selected ||
      selected.locked ||
      selected.id !== assignment.tableId
    )
      return;
    try {
      const next = setSeatingAssignmentMember(
        plan,
        guestSizes,
        assignment.id,
        memberId,
        newSecureUuid,
      );
      pendingAssignmentFocus.current = memberId
        ? (next.assignments.find((row) => row.memberId === memberId)?.id ?? null)
        : assignment.id;
      commit(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "עדכון השם במקום הקיים נכשל");
    }
  }

  function changeSeat(assignmentId: string, seat: string) {
    if (!canEdit || !guestDataReady || !selected || selected.locked) return;
    const assignment = plan.assignments.find((item) => item.id === assignmentId);
    if (
      !assignment ||
      assignment.tableId !== selected.id ||
      (assignment.memberId && !memberDataReady)
    )
      return;
    try {
      const seatNumber = seat ? Number(seat) : null;
      const next = setSeatingAssignmentNumber(
        plan,
        guestSizes,
        assignmentId,
        seatNumber,
        newSecureUuid,
      );
      if (next === plan) return;
      if (assignment.count > 1)
        pendingAssignmentFocus.current =
          next.assignments.find(
            (row) => row.tableId === selected.id && row.seatNumber === seatNumber,
          )?.id ?? null;
      commit(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "בחירת המושב נכשלה");
    }
  }

  function moveAssignment(assignmentId: string, tableId: string) {
    if (!canEdit || !guestDataReady) return;
    const assignment = plan.assignments.find((item) => item.id === assignmentId);
    if (assignment?.memberId && !memberDataReady) return;
    if (!assignment || assignment.tableId === tableId) return;
    const source = plan.tables.find((item) => item.id === assignment.tableId);
    if (source?.locked) {
      setError("השולחן נעול לעריכה");
      return;
    }
    try {
      const without = {
        ...plan,
        assignments: plan.assignments.filter((item) => item.id !== assignmentId),
      };
      commit(
        addSeatingAssignment(without, guestSizes, { ...assignment, tableId, seatNumber: null }),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "העברת השיבוץ נכשלה");
    }
  }

  function removeAssignment(assignmentId: string) {
    if (!canEdit || !canViewGuests || !selected || selected.locked) return;
    commit({ ...plan, assignments: plan.assignments.filter((item) => item.id !== assignmentId) });
  }

  function seatingReviewStatus(focus: SeatingNoticeFocus, fromNotice: boolean) {
    if (layoutLoading) return { message: "טוענים את הסקיצה…" };
    if (fromNotice) {
      if (!layoutState.activeId) return { message: "אין כרגע סקיצה פעילה לאירוע." };
      if (currentDraft.id !== layoutState.activeId)
        return { message: "כדי לבדוק את ההתראה חזרו לסקיצה הפעילה בבחירת החלופות." };
    }
    const checkReplies = focus !== "unassigned" && canViewRsvp;
    if (guestDataReady && (!checkReplies || rsvpReady)) return null;
    if (
      guestSource.error ||
      sourceRefreshFailed ||
      (checkReplies && (rsvpSource.error || rsvpSource.rowsRefreshError))
    )
      return {
        message: fromNotice
          ? "לא ניתן לבדוק את ההתראה כרגע. נסו לרענן את נתוני המוזמנים."
          : "לא ניתן לבדוק את השיבוצים כרגע. נסו לרענן את נתוני המוזמנים.",
      };
    return {
      message: "בודקים את השיבוצים מול נתוני המוזמנים…",
      refreshing:
        !guestSource.loading &&
        (!checkReplies || (!rsvpSource.loading && rsvpSource.rowsLoadedHere)),
    };
  }

  function seatingReview(focus: SeatingNoticeFocus, source: "notice" | "summary") {
    return (
      <SeatingNoticeReview
        key={JSON.stringify([location.key, currentDraft.id, focus])}
        source={source}
        focus={focus}
        plan={plan}
        summary={seatingSummary}
        guests={guestSource.allGuests}
        guestNames={guestNames}
        assigned={assignedByGroup}
        occupied={seated}
        responses={canViewRsvp ? rsvpSource.rows : null}
        reconciliation={rsvpReconciliation}
        conflictTargets={conflictTargets}
        warnings={warnings}
        canEdit={canEdit}
        status={seatingReviewStatus(focus, source === "notice")}
        onInspect={inspectNoticeItem}
        onPrepare={prepareReviewAssignment}
      />
    );
  }

  function layoutStatus() {
    if (layoutLoading) return "טוענים חלופות הושבה שמורות מהאירוע.";
    if (currentDraft.conflict)
      return "מוצגת טיוטה מקומית. בדקו את החלופה הפעילה לפני הכוונת אורחים.";
    if (hasUnsavedLayouts)
      return canEditPermission
        ? "יש שינויים שטרם נשמרו בסביבת העבודה. לחצו ״שמור סקיצה״ לפני עזיבת העמוד."
        : "יש שינויים שטרם נשמרו. העריכה אינה זמינה כרגע.";
    if (currentDraft.version === null) return "עדיין אין סקיצה שמורה לאירוע.";
    return canEditPermission
      ? "הסקיצה נטענה מהאירוע. שינויים חדשים יישמרו רק לאחר לחיצה על ״שמור סקיצה״."
      : "הסקיצה נטענה מהאירוע.";
  }

  return (
    <main className="mx-auto max-w-7xl px-4 py-6 md:px-6 print:max-w-none print:p-0">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <p className="text-sm text-muted-foreground">{eventName}</p>
          <h1 className="font-display text-3xl">סקיצת האולם</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          {canViewGuests && (
            <button
              type="button"
              onClick={refreshGuestsAndRsvp}
              disabled={
                guestSource.refreshing ||
                memberSource.loading ||
                (canViewRsvp && rsvpSource.refreshing)
              }
              className="rounded-full border border-border px-4 py-2 text-sm hover:bg-secondary disabled:opacity-50"
            >
              רענון נתוני מוזמנים
            </button>
          )}
          <Link
            to="/guests"
            className="rounded-full border border-border px-4 py-2 text-sm hover:bg-secondary"
          >
            חזרה למוזמנים
          </Link>
        </div>
      </div>
      {!layoutError && (
        <div
          role="status"
          className="mb-5 rounded-2xl border border-gold/40 bg-gold/10 p-4 text-sm print:hidden"
        >
          {layoutStatus()}
        </div>
      )}
      {layoutError && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive print:hidden"
        >
          <span>{layoutError}</span>
          <button
            type="button"
            onClick={() => void reloadLayouts()}
            className="rounded-lg border border-destructive/40 px-3 py-2"
          >
            רענון חלופות
          </button>
        </div>
      )}
      {noticeFocus &&
        !layoutError &&
        !currentDraft.conflict &&
        seatingReview(noticeFocus, "notice")}
      {layoutNotice && (
        <p
          role="status"
          className="mb-4 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm print:hidden"
        >
          {layoutNotice}
        </p>
      )}
      {currentDraft.conflict && (
        <p
          role="alert"
          className="mb-4 rounded-xl border border-destructive/40 p-3 text-sm text-destructive print:hidden"
        >
          הסקיצה בשרת השתנתה. הטיוטה המקומית נשארה כאן. שכפלו אותה כחלופה חדשה כדי לשמור את העריכות
          שלכם, או רעננו את החלופות כדי לטעון את הגרסה מהשרת.
        </p>
      )}
      {canViewGuests && (guestSource.refreshing || memberSource.loading) && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm print:hidden">
          מרעננים נתוני מוזמנים. שיבוץ קבוצות ממתין לרשימת הקבוצות; שיבוץ אישי ממתין גם לפירוט
          המשתתפים.
        </p>
      )}
      {canViewGuests && (guestSource.error || sourceRefreshFailed) && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm print:hidden">
          רשימת הקבוצות אינה מעודכנת. השיבוץ חסום עד לרענון מוצלח בכפתור ״רענון נתוני מוזמנים״.
        </p>
      )}
      {canViewGuests && memberSource.error && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm print:hidden">
          פירוט המשתתפים לא נטען. שיבוץ אישי ומספרי מושבים ממתינים לרענון.
          {guestDataReady && " שיבוץ קבוצות עדיין אפשרי."}
        </p>
      )}
      {!canEditPermission && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm print:hidden">
          {permissionChecking
            ? "בודקים הרשאות עריכה..."
            : permissionError
              ? "לא הצלחנו לבדוק את מצב המנוי. העריכה חסומה עד לטעינה תקינה."
              : "סביבת העבודה במצב צפייה בלבד."}
        </p>
      )}
      <section
        aria-label="חלופות סקיצה"
        className="mb-4 flex flex-wrap items-end gap-2 rounded-2xl border border-border bg-card p-3 print:hidden"
      >
        <label className="min-w-[160px] flex-1 text-sm">
          חלופה
          <select
            value={layoutState.selectedId}
            onChange={(event) => selectLayout(event.target.value)}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
          >
            {layoutState.drafts.map((draft) => (
              <option key={draft.id} value={draft.id}>
                {draft.name}
                {draft.conflict
                  ? " · טיוטה מקומית"
                  : !layoutError && !layoutLoading && draft.id === layoutState.activeId
                    ? " · פעילה"
                    : ""}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={layoutLoading || layoutSaving}
          onClick={() => void reloadLayouts()}
          className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-40"
        >
          רענון חלופות
        </button>
        <label className="min-w-[160px] flex-1 text-sm">
          שם הסקיצה
          <input
            value={currentDraft.name}
            disabled={!canEdit}
            onChange={(event) =>
              setLayoutState((current) => ({
                ...current,
                drafts: current.drafts.map((draft) =>
                  draft.id === current.selectedId ? { ...draft, name: event.target.value } : draft,
                ),
              }))
            }
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
          />
        </label>
        <button
          type="button"
          disabled={!canEdit}
          onClick={() => createLayout(false)}
          className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-40"
        >
          סקיצה חדשה
        </button>
        <button
          type="button"
          disabled={!canEdit}
          onClick={() => createLayout(true)}
          className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-40"
        >
          שכפל חלופה
        </button>
        <button
          type="button"
          disabled={
            !canEdit ||
            currentDraft.conflict ||
            (currentDraft.version !== null && !layoutIsDirty(currentDraft))
          }
          onClick={() => void saveCurrentLayout()}
          className="rounded-lg bg-rose px-3 py-2 text-sm text-white disabled:opacity-40"
        >
          {layoutSaving ? "שומרים..." : "שמור סקיצה"}
        </button>
        <button
          type="button"
          disabled={
            !canEdit || currentDraft.conflict || layoutState.activeId === layoutState.selectedId
          }
          onClick={() => void activateCurrentLayout()}
          className="rounded-lg border border-gold/50 bg-gold/10 px-3 py-2 text-sm disabled:opacity-40"
        >
          סמן כפעילה
        </button>
        <button
          type="button"
          disabled={!canEdit || currentDraft.conflict || layoutState.drafts.length <= 1}
          onClick={() => void deleteCurrentLayout()}
          className="rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive disabled:opacity-40"
        >
          מחק חלופה
        </button>
      </section>
      <HallSettingsEditor
        key={`${currentDraft.id}:${hall.widthMeters}:${hall.lengthMeters}:${hall.unit}:${hall.shape}`}
        hall={hall}
        canEdit={canEdit}
        onSave={(nextHall) => {
          commit(changeHallSettings(plan, nextHall));
          setViewport(fitViewport(nextHall));
        }}
      />
      <section
        aria-label="תמונת רקע לסקיצה"
        className="mb-4 rounded-2xl border border-border bg-card p-3 print:hidden"
      >
        <h2 className="font-semibold">תמונת רקע לסקיצה</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          {canEditPermission
            ? "בחרו תמונה לתצוגה מקדימה במכשיר הזה. כדי לשתף אותה עם מי שיכול לצפות בסקיצה, צרפו אותה ולחצו על ״שמור סקיצה״. אפשר לשמור תמונות עד 10MB."
            : "התמונה זמינה למי שיכול לצפות בסקיצה."}
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          {canEditPermission && (
            <label className="block min-w-0 max-w-full text-sm">
              בחרו תמונת אולם
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={!canEdit}
                onChange={(event) => {
                  backdrop.select(event.currentTarget.files?.[0]);
                  event.currentTarget.value = "";
                }}
                className="mt-1 block max-w-full text-sm disabled:opacity-40"
              />
            </label>
          )}
          {background && (
            <>
              <label className="text-sm">
                התאמה
                <select
                  value={background.fit}
                  disabled={!canEdit}
                  onChange={(event) =>
                    backdrop.change({ fit: event.target.value as BackgroundFit })
                  }
                  className="mt-1 block rounded-lg border border-border bg-background px-2 py-2"
                >
                  <option value="contain">התאם תמונה מלאה</option>
                  <option value="cover">מלא חלל וחתוך שוליים</option>
                </select>
              </label>
              <label className="text-sm">
                קנה מידה · {Math.round(background.scale * 100)}%
                <input
                  type="range"
                  min="0.5"
                  max="2.5"
                  step="0.05"
                  value={background.scale}
                  disabled={!canEdit}
                  onChange={(event) => backdrop.change({ scale: Number(event.target.value) })}
                  className="mt-2 block w-36"
                />
              </label>
              <label className="text-sm">
                שקיפות · {Math.round(background.opacity * 100)}%
                <input
                  type="range"
                  min="0.1"
                  max="1"
                  step="0.05"
                  value={background.opacity}
                  disabled={!canEdit}
                  onChange={(event) => backdrop.change({ opacity: Number(event.target.value) })}
                  className="mt-2 block w-36"
                />
              </label>
            </>
          )}
          {backdrop.localFile && background && !backdrop.tooLarge && (
            <button
              type="button"
              disabled={!canEdit}
              onClick={backdrop.attach}
              className="min-h-11 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-40"
            >
              צרפו לשמירת הסקיצה
            </button>
          )}
          {backdrop.hasImage && canEditPermission && (
            <button
              type="button"
              disabled={!canEdit}
              onClick={backdrop.remove}
              className="min-h-11 rounded-xl border border-destructive/40 px-3 py-2 text-sm text-destructive disabled:opacity-40"
            >
              {backdrop.localFile ? "בטלו תצוגה מקדימה" : "הסר רקע"}
            </button>
          )}
        </div>
        {background && (
          <p className="mt-2 break-words text-xs text-muted-foreground">
            {backdrop.localFile ? (
              <>
                תצוגה מקומית בלבד · <bdi>{backdrop.localFile.name}</bdi>
              </>
            ) : layoutIsDirty(currentDraft) ? (
              "רקע מצורף לטיוטה · לחצו ״שמור סקיצה״ לשמירת השינויים"
            ) : (
              "רקע שמור בסקיצה"
            )}{" "}
            ·{" "}
            <bdi>
              {background.imageWidth}×{background.imageHeight}
            </bdi>{" "}
            פיקסלים
          </p>
        )}
        {backdrop.tooLarge && (
          <p role="status" className="mt-2 text-sm">
            אפשר להציג את הקובץ במכשיר בלבד. לשמירת הרקע בחרו תמונה עד 10MB.
          </p>
        )}
        {backgroundLoading && (
          <p role="status" className="mt-2 text-sm text-muted-foreground">
            טוענים את תמונת הרקע…
          </p>
        )}
        {backgroundError && (
          <div role="alert" className="mt-2 text-sm text-destructive">
            {backgroundError}
            {backdrop.retry && (
              <button type="button" className="ms-2 min-h-11 underline" onClick={backdrop.retry}>
                נסו שוב
              </button>
            )}
          </div>
        )}
      </section>
      {error && (
        <p
          role="alert"
          className="mb-3 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive print:hidden"
        >
          {error}
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2 print:hidden">
        <label className="text-sm">
          גודל דף{" "}
          <select
            aria-label="גודל דף לייצוא PDF"
            value={printPaper}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "A4" || value === "A3") setPrintPaper(value);
            }}
            className="rounded-full border border-border bg-card px-3 py-2"
          >
            <option value="A4">A4</option>
            <option value="A3">A3</option>
          </select>
        </label>
        <label className="text-sm">
          כיוון{" "}
          <select
            aria-label="כיוון דף לייצוא PDF"
            value={printOrientation}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "portrait" || value === "landscape") setPrintOrientation(value);
            }}
            className="rounded-full border border-border bg-card px-3 py-2"
          >
            <option value="landscape">לרוחב</option>
            <option value="portrait">לאורך</option>
          </select>
        </label>
        <label className="text-sm">
          תוכן{" "}
          <select
            aria-label="תוכן לייצוא PDF"
            value={printContent}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "map" || value === "both" || value === "list") setPrintContent(value);
            }}
            className="rounded-full border border-border bg-card px-3 py-2"
          >
            <option value="map">סקיצה בלבד</option>
            <option value="both">סקיצה ורשימות</option>
            <option value="list">רשימת שולחנות בלבד</option>
          </select>
        </label>
        <button
          type="button"
          onClick={downloadPdf}
          disabled={!!printBlock || preparingPdf}
          title={printBlock ?? undefined}
          aria-busy={preparingPdf}
          className="inline-flex min-h-11 items-center gap-1 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Download size={16} aria-hidden="true" />
          {preparingPdf ? "מכינים את הקובץ…" : "הורדת PDF"}
        </button>
        <button
          type="button"
          onClick={() => window.print()}
          disabled={!!printBlock}
          title={printBlock ?? undefined}
          className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Printer size={15} /> הדפסה / שמירה כ־PDF בדפדפן
        </button>
        {pdfMessage && (
          <span role="status" className="text-sm text-destructive">
            {pdfMessage}
          </span>
        )}
        {printContent !== "map" && printUnavailable && (
          <span role="status" className="text-sm text-destructive">
            נתוני המוזמנים בשיבוצים חסרים. טענו אותם מחדש לפני יצוא PDF.
          </span>
        )}
        {SHAPES.map((shape) => (
          <button
            key={shape.value}
            type="button"
            disabled={!canEdit}
            onClick={() => addTable(shape.value)}
            className="inline-flex items-center gap-1 rounded-full bg-gold/15 px-3 py-2 text-sm ring-1 ring-gold/40 disabled:opacity-40"
          >
            <Plus size={15} /> שולחן {shape.label}
          </button>
        ))}
        <select
          aria-label="סוג אובייקט באולם"
          value={newObjectKind}
          onChange={(event) => setNewObjectKind(event.target.value as HallObject["kind"])}
          className="rounded-lg border border-border bg-card px-2 py-2 text-sm"
        >
          {OBJECT_KINDS.map((kind) => (
            <option key={kind.value} value={kind.value}>
              {kind.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!canEdit}
          onClick={() => addObject(newObjectKind)}
          className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-2 text-sm disabled:opacity-40"
        >
          <Plus size={15} /> הוסף אובייקט
        </button>
        <button
          type="button"
          disabled={!canEdit || !history.past.length}
          onClick={() => {
            clearSelection();
            setHistory((current) => ({
              past: current.past.slice(0, -1),
              present: current.past.at(-1) ?? current.present,
              future: [current.present, ...current.future],
            }));
          }}
          className="rounded-full border border-border p-2 disabled:opacity-40"
          aria-label="בטל פעולה"
        >
          <RotateCcw size={17} />
        </button>
        <button
          type="button"
          disabled={!canEdit || !history.future.length}
          onClick={() => {
            clearSelection();
            setHistory((current) => ({
              past: [...current.past, current.present],
              present: current.future[0] ?? current.present,
              future: current.future.slice(1),
            }));
          }}
          className="rounded-full border border-border p-2 disabled:opacity-40"
          aria-label="בצע שוב"
        >
          <RotateCw size={17} />
        </button>
        <button
          type="button"
          aria-pressed={snapEnabled}
          disabled={!canEdit}
          onClick={() => setSnapEnabled((current) => !current)}
          className="rounded-full border border-border px-3 py-2 text-sm disabled:opacity-40"
        >
          הצמדה לרשת · {hallDisplayLength(SEATING_GRID_STEP / 50, hall.unit)}{" "}
          {hall.unit === "m" ? "מ׳" : "רגל"}: {snapEnabled ? "פעילה" : "כבויה"}
        </button>
        <button
          type="button"
          onClick={() => zoom(0.8)}
          className="rounded-full border border-border p-2"
          aria-label="התקרב"
        >
          <ZoomIn size={17} />
        </button>
        <button
          type="button"
          onClick={() => zoom(1.25)}
          className="rounded-full border border-border p-2"
          aria-label="התרחק"
        >
          <ZoomOut size={17} />
        </button>
        <button
          type="button"
          onClick={() => setViewport(fitViewport(hall))}
          className="rounded-full border border-border px-3 py-2 text-sm"
        >
          התאם למסך
        </button>
      </div>
      {plan.tables.length + plan.objects.length > 0 && (
        <details className="mb-3 rounded-xl border border-border bg-card p-3 print:hidden">
          <summary className="cursor-pointer font-medium">
            בחירה מרובה ויישור · {selectedKeys.length} נבחרו
          </summary>
          <p className="mt-2 text-sm text-muted-foreground">
            במחשב בחרו כמה פריטים עם Ctrl או ⌘ ולחיצה. בטלפון בחרו אותם ברשימה. פריטים נעולים נשארים
            במקומם.
          </p>
          <div className="mt-3 flex max-h-40 flex-wrap gap-3 overflow-y-auto">
            {plan.tables.map((table) => (
              <label key={table.id} className="inline-flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={selectedKeys.includes(`table:${table.id}`)}
                  onChange={() => selectItem(`table:${table.id}`, true)}
                />
                {seatingTableLabel(table)}
                {table.locked ? " · נעול" : ""}
              </label>
            ))}
            {plan.objects.map((object) => (
              <label key={object.id} className="inline-flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={selectedKeys.includes(`object:${object.id}`)}
                  onChange={() => selectItem(`object:${object.id}`, true)}
                />
                {object.label}
                {object.locked ? " · נעול" : ""}
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="יישור פריטים נבחרים">
            {(
              [
                ["left", "שמאל"],
                ["center", "מרכז אופקי"],
                ["right", "ימין"],
                ["top", "למעלה"],
                ["middle", "מרכז אנכי"],
                ["bottom", "למטה"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                disabled={!canEdit || selectedKeys.length < 2}
                onClick={() => alignSelection(mode)}
                className="rounded-lg border border-border px-2 py-1.5 text-sm disabled:opacity-40"
              >
                {label}
              </button>
            ))}
          </div>
          <div
            className="mt-3 flex flex-wrap items-center gap-2"
            role="group"
            aria-label="הזזת בחירה מרובה"
          >
            <span className="text-sm">הזיזו יחד:</span>
            {(
              [
                ["למעלה", 0, -1, ArrowUp],
                ["למטה", 0, 1, ArrowDown],
                ["שמאלה", -1, 0, ArrowLeft],
                ["ימינה", 1, 0, ArrowRight],
              ] as const
            ).map(([label, x, y, Icon]) => (
              <button
                key={label}
                type="button"
                aria-label={`הזז בחירה ${label}`}
                disabled={!canEdit || selectedKeys.length < 2}
                onClick={() =>
                  moveSelection(
                    x * (snapEnabled ? SEATING_GRID_STEP : 10),
                    y * (snapEnabled ? SEATING_GRID_STEP : 10),
                  )
                }
                className="rounded-lg border border-border p-2 disabled:opacity-40"
              >
                <Icon size={16} />
              </button>
            ))}
          </div>
        </details>
      )}
      <div
        role="group"
        aria-label="מקרא תפוסת שולחנות"
        className="mb-3 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground print:hidden"
      >
        {OCCUPANCY_STATES.map((state) => {
          const presentation = OCCUPANCY_PRESENTATION[state];
          return (
            <span key={state} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-3 rounded-full border"
                style={{ backgroundColor: presentation.fill, borderColor: presentation.stroke }}
              />
              {presentation.label}
            </span>
          );
        })}
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_18rem] print:hidden">
        <div className="relative overflow-hidden rounded-2xl border border-border bg-card">
          <svg
            ref={svgRef}
            role="img"
            aria-label="סקיצת אולם. בחרו שולחן לעריכה, גררו שולחן לשינוי מיקום או גררו אליו קבוצת הזמנה מהפאנל. בשתי אצבעות ניתן להגדיל ולהזיז את הסקיצה."
            viewBox={`${viewport.x} ${viewport.y} ${viewport.width} ${viewport.height}`}
            onPointerDownCapture={(event) => {
              if (event.pointerType !== "touch") return;
              touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
              event.currentTarget.setPointerCapture(event.pointerId);
              if (touchPointersRef.current.size >= 2) {
                pinchingRef.current = true;
                dragRef.current = null;
                setPreviewPosition(null);
                setGroupPreview(null);
              }
            }}
            onPointerDown={(event) => {
              if (pinchingRef.current) return;
              dragRef.current = {
                kind: "pan",
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                view: viewport,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onTouchEnd={(event) => {
              // Pointer handlers already select the item. WebKit can send the
              // follow-up click to a control in the sheet just opened over it.
              if (isMobile && event.cancelable) event.preventDefault();
            }}
            onPointerCancel={(event) => onPointerEnd(event, true)}
            className="w-full touch-none select-none"
            style={{
              aspectRatio: `${hallSize.width} / ${hallSize.height}`,
            }}
          >
            <defs>
              <pattern
                id={`${canvasClipId}-grid`}
                width={SEATING_GRID_STEP}
                height={SEATING_GRID_STEP}
                patternUnits="userSpaceOnUse"
              >
                <path
                  d={`M ${SEATING_GRID_STEP} 0 L 0 0 0 ${SEATING_GRID_STEP}`}
                  fill="none"
                  stroke="#80939b"
                  strokeOpacity="0.32"
                  strokeWidth="1"
                />
              </pattern>
              <clipPath id={canvasClipId}>
                {hall.shape === "rectangle" ? (
                  <rect x="0" y="0" width={hallSize.width} height={hallSize.height} />
                ) : (
                  <ellipse
                    cx={hallSize.width / 2}
                    cy={hallSize.height / 2}
                    rx={hallSize.width / 2}
                    ry={hallSize.height / 2}
                  />
                )}
              </clipPath>
            </defs>
            {background && backgroundRect && (
              <image
                href={background.url}
                x={backgroundRect.x}
                y={backgroundRect.y}
                width={backgroundRect.width}
                height={backgroundRect.height}
                opacity={background.opacity}
                preserveAspectRatio="none"
                clipPath={`url(#${canvasClipId})`}
                pointerEvents="none"
              />
            )}
            <rect
              x="0"
              y="0"
              width={hallSize.width}
              height={hallSize.height}
              fill={`url(#${canvasClipId}-grid)`}
              clipPath={`url(#${canvasClipId})`}
              pointerEvents="none"
            />
            {hall.shape === "rectangle" ? (
              <rect
                x="0"
                y="0"
                width={hallSize.width}
                height={hallSize.height}
                fill="transparent"
                stroke="currentColor"
                strokeWidth="3"
              />
            ) : (
              <ellipse
                cx={hallSize.width / 2}
                cy={hallSize.height / 2}
                rx={hallSize.width / 2}
                ry={hallSize.height / 2}
                fill="transparent"
                stroke="currentColor"
                strokeWidth="3"
              />
            )}
            {plan.objects.map((object) => {
              const position =
                groupPreview?.[`object:${object.id}`] ??
                (previewPosition?.targetId === object.id ? previewPosition : object);
              const active = selectedKeys.includes(`object:${object.id}`);
              return (
                <g
                  key={object.id}
                  transform={`translate(${position.x} ${position.y}) rotate(${object.rotation} ${object.width / 2} ${object.height / 2})`}
                  onPointerDown={(event) => onPointerDownObject(event, object)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      selectItem(`object:${object.id}`, event.ctrlKey || event.metaKey);
                      if (isMobile && !event.ctrlKey && !event.metaKey) setMobileSheetOpen(true);
                    }
                  }}
                  tabIndex={0}
                  role="button"
                  aria-label={`${object.label}, אובייקט באולם`}
                  className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary-deep"
                >
                  <rect
                    width={object.width}
                    height={object.height}
                    rx={object.kind === "dance_floor" ? 4 : 10}
                    fill={
                      object.kind === "zone"
                        ? active
                          ? "#f7ddb0"
                          : "#fff1d6"
                        : active
                          ? "#b7d5d4"
                          : "#dcebea"
                    }
                    stroke={active ? "#226c69" : "#6b9a98"}
                    strokeWidth="3"
                  />
                  <text
                    x={object.width / 2}
                    y={object.height / 2}
                    dominantBaseline="middle"
                    textAnchor="middle"
                    fontSize="15"
                    fill="#194d4b"
                    transform={`rotate(${-object.rotation} ${object.width / 2} ${object.height / 2})`}
                  >
                    {object.label}
                  </text>
                </g>
              );
            })}
            {plan.tables.map((table) => {
              const dimensions = tableDimensions(table);
              const zoneLabel =
                table.zone && table.zone.length > 16 ? `${table.zone.slice(0, 15)}…` : table.zone;
              const position =
                groupPreview?.[`table:${table.id}`] ??
                (previewPosition?.targetId === table.id ? previewPosition : table);
              const active = selectedKeys.includes(`table:${table.id}`);
              const outOfBounds = outOfBoundsTables.some((warning) => warning.tableId === table.id);
              const occupiedPlaces = seated.get(table.id) ?? 0;
              const occupancyState = seatingOccupancyState(occupiedPlaces, table.capacity);
              const occupancy = OCCUPANCY_PRESENTATION[occupancyState];
              return (
                <g
                  key={table.id}
                  data-seating-table-id={table.id}
                  data-seating-occupancy={occupancyState}
                  transform={`translate(${position.x} ${position.y}) rotate(${table.rotation})`}
                  onPointerDown={(event) => onPointerDownTable(event, table)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      selectItem(`table:${table.id}`, event.ctrlKey || event.metaKey);
                      if (isMobile && !event.ctrlKey && !event.metaKey) setMobileSheetOpen(true);
                    }
                  }}
                  tabIndex={0}
                  role="button"
                  aria-label={`${seatingTableLabel(table)}${table.zone ? `, אזור ${table.zone}` : ""}, ${occupiedPlaces} מתוך ${table.capacity} מקומות, ${occupancy.label}${outOfBounds ? ", חורג מגבולות האולם" : ""}`}
                  className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary-deep"
                >
                  <title>{`${seatingTableLabel(table)} · ${occupiedPlaces}/${table.capacity} · ${occupancy.label}`}</title>
                  {table.shape === "round" ? (
                    <circle
                      r={dimensions.width / 2}
                      fill={occupancy.fill}
                      stroke={
                        dropTarget?.tableId === table.id
                          ? dropTarget.valid
                            ? "#0f766e"
                            : "#b42318"
                          : outOfBounds || occupancyState === "over"
                            ? "#b42318"
                            : active
                              ? "#ab6b20"
                              : occupancy.stroke
                      }
                      strokeWidth="3"
                    />
                  ) : (
                    <rect
                      x={-dimensions.width / 2}
                      y={-dimensions.height / 2}
                      width={dimensions.width}
                      height={dimensions.height}
                      rx="12"
                      fill={occupancy.fill}
                      stroke={
                        dropTarget?.tableId === table.id
                          ? dropTarget.valid
                            ? "#0f766e"
                            : "#b42318"
                          : outOfBounds || occupancyState === "over"
                            ? "#b42318"
                            : active
                              ? "#ab6b20"
                              : occupancy.stroke
                      }
                      strokeWidth="3"
                    />
                  )}
                  <text
                    y="-5"
                    textAnchor="middle"
                    fontSize="16"
                    fill="#432f20"
                    transform={`rotate(${-table.rotation})`}
                  >
                    {seatingTableLabel(table)}
                  </text>
                  <text
                    y="18"
                    textAnchor="middle"
                    fontSize="13"
                    fill="#594537"
                    transform={`rotate(${-table.rotation})`}
                  >
                    {occupiedPlaces}/{table.capacity}
                  </text>
                  {table.locked && (
                    <text y="40" textAnchor="middle" fontSize="13" fill="#594537">
                      נעול
                    </text>
                  )}
                  {zoneLabel && (
                    <text
                      y={dimensions.height / 2 + 17}
                      textAnchor="middle"
                      direction="rtl"
                      fontSize="12"
                      fill="#3c4a4a"
                      transform={`rotate(${-table.rotation})`}
                    >
                      {zoneLabel}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          <div
            ref={canvasDropRef}
            className="absolute inset-0"
            style={{ pointerEvents: "none" }}
            onDragOver={dragOverCanvas}
            onDragLeave={() => setDropTarget(null)}
            onDrop={dropGuestOnCanvas}
          />
          {!plan.tables.length && !plan.objects.length && (
            <p className="p-4 text-center text-sm text-muted-foreground">
              הוסיפו שולחן או אובייקט כדי להתחיל לבנות את הסקיצה.
            </p>
          )}
        </div>
        {(selected || selectedObject) && !showMobileSheet && (
          <button
            type="button"
            data-seating-sheet-reopen
            onClick={() => setMobileSheetOpen(true)}
            className="rounded-xl border border-border bg-card px-4 py-3 text-sm font-semibold md:hidden"
          >
            פתח פרטי {selected ? "השולחן" : "האובייקט"} ושיבוץ
          </button>
        )}
        {showMobileSheet && (
          <div
            aria-hidden="true"
            className="fixed inset-0 z-40 bg-slate-950/60 md:hidden"
            onClick={() => setMobileSheetOpen(false)}
          />
        )}
        <aside
          ref={mobilePanelRef}
          role={showMobileSheet ? "dialog" : undefined}
          aria-modal={showMobileSheet ? "true" : undefined}
          aria-label={showMobileSheet ? `פרטי ${detailTitle}` : undefined}
          onKeyDown={onMobileSheetKeyDown}
          className={`rounded-2xl border border-border bg-card p-4 ${
            showMobileSheet
              ? "fixed inset-x-0 bottom-0 z-50 max-h-[85dvh] overflow-y-auto rounded-b-none pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl md:static md:max-h-none md:overflow-visible md:rounded-b-2xl"
              : selected || selectedObject
                ? "hidden md:block"
                : ""
          }`}
        >
          {showMobileSheet && (
            <div className="mb-3 flex items-center justify-between gap-3 border-b border-border pb-3 md:hidden">
              <strong className="min-w-0 truncate text-base">{detailTitle}</strong>
              <button
                type="button"
                data-seating-sheet-close
                onClick={() => setMobileSheetOpen(false)}
                className="rounded-lg border border-border px-3 py-2 text-sm"
              >
                סגור
              </button>
            </div>
          )}
          {canEdit && canViewGuests && (
            <section
              aria-label="קבוצות לגרירה לשולחן"
              className="mb-5 hidden border-b border-border pb-4 md:block"
            >
              <h2 className="font-semibold">שיבוץ בגרירה</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                גררו קבוצה לשולחן כדי לשבץ את כל המקומות הזמינים לפי המסנן הנוכחי. לשיבוץ חלקי, אישי
                או לעבודה במגע ובמקלדת, בחרו שולחן והשתמשו בטופס השיבוץ.
              </p>
              {dropTarget && (
                <p role="status" className="mt-2 text-xs" aria-live="polite">
                  {dropTarget.valid
                    ? `שחררו על ${plan.tables.find((table) => table.id === dropTarget.tableId)?.name ?? "השולחן"} כדי לשבץ.`
                    : "לא ניתן לשבץ כאן את כל המקומות הזמינים: השולחן נעול או שאין בו מספיק מקומות."}
                </p>
              )}
              {guestSource.loading ? (
                <p role="status" className="mt-2 text-sm">
                  טוענים קבוצות הזמנה...
                </p>
              ) : guestSource.error ? (
                <div role="alert" className="mt-2 text-sm text-destructive">
                  <p>רשימת המוזמנים אינה זמינה לשיבוץ.</p>
                  <button
                    type="button"
                    onClick={() => void refreshSeatingSources()}
                    className="underline"
                  >
                    נסו שוב
                  </button>
                </div>
              ) : (
                <>
                  <input
                    type="search"
                    value={dragSearch}
                    onChange={(event) => setDragSearch(event.target.value)}
                    placeholder="חיפוש קבוצה לגרירה"
                    aria-label="חיפוש קבוצה לגרירה"
                    className="mt-3 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
                  />
                  <p className="mt-2 text-xs text-muted-foreground">
                    {dragCandidates.length} קבוצות מתאימות
                    {dragCandidates.length > 40 ? " · מוצגות 40 הראשונות; חפשו לפי שם" : ""}
                  </p>
                  {requiresRsvp && !rsvpReady && (
                    <p role="status" className="mt-2 text-xs text-destructive">
                      ממתינים לנתוני RSVP לפני שיבוץ במסנן הנוכחי.
                    </p>
                  )}
                  <ul className="mt-2 max-h-56 space-y-2 overflow-y-auto">
                    {dragCandidates.slice(0, 40).map((guest) => {
                      const free = remainingSeatingCandidateCount(
                        guest,
                        assignedByGroup.get(guest.id) ?? 0,
                        candidateMode,
                        candidateResponses,
                      );
                      return (
                        <li key={guest.id}>
                          <button
                            type="button"
                            draggable={guestDataReady && free > 0}
                            onDragStart={(event) => startGuestDrag(event, guest.id)}
                            onDragEnd={() => {
                              guestDragRef.current = null;
                              setDropTarget(null);
                              if (canvasDropRef.current)
                                canvasDropRef.current.style.pointerEvents = "none";
                            }}
                            onClick={() => setSelectedGuestId(guest.id)}
                            className="w-full cursor-grab rounded-lg border border-border bg-background px-3 py-2 text-right text-sm active:cursor-grabbing"
                            aria-label={`${guest.full_name}, ${free} מקומות זמינים; גררו לשולחן או בחרו לשיבוץ בטופס`}
                          >
                            <span className="block font-medium">{guest.full_name}</span>
                            <span className="text-xs text-muted-foreground">
                              {free} מקומות זמינים
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
          )}
          <h2 data-seating-details tabIndex={-1} className="mb-3 font-semibold">
            {detailTitle}
          </h2>
          {selectedObject ? (
            <div className="space-y-3 text-sm">
              <label className="block">
                שם האובייקט
                <input
                  value={selectedObject.label}
                  disabled={!canEdit || selectedObject.locked}
                  onChange={(event) => editObject({ label: event.target.value })}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                />
              </label>
              <label className="block">
                רוחב
                <input
                  type="number"
                  min="1"
                  value={selectedObject.width}
                  disabled={!canEdit || selectedObject.locked}
                  onChange={(event) => editObject({ width: Number(event.target.value) })}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                />
              </label>
              <label className="block">
                גובה
                <input
                  type="number"
                  min="1"
                  value={selectedObject.height}
                  disabled={!canEdit || selectedObject.locked}
                  onChange={(event) => editObject({ height: Number(event.target.value) })}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                />
              </label>
              <label className="block">
                זווית סיבוב
                <input
                  type="range"
                  min="0"
                  max="350"
                  step="10"
                  value={selectedObject.rotation}
                  disabled={!canEdit || selectedObject.locked}
                  onChange={(event) => editObject({ rotation: Number(event.target.value) })}
                  className="mt-1 w-full disabled:opacity-50"
                />
                {selectedObject.rotation}°
              </label>
              <div>
                <p className="mb-1">מיקום</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    aria-label="הזז אובייקט למעלה"
                    disabled={!canEdit || selectedObject.locked}
                    onClick={() => moveSelectedObject(0, snapEnabled ? -SEATING_GRID_STEP : -10)}
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowUp size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label="הזז אובייקט למטה"
                    disabled={!canEdit || selectedObject.locked}
                    onClick={() => moveSelectedObject(0, snapEnabled ? SEATING_GRID_STEP : 10)}
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowDown size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label="הזז אובייקט שמאלה"
                    disabled={!canEdit || selectedObject.locked}
                    onClick={() => moveSelectedObject(snapEnabled ? -SEATING_GRID_STEP : -10, 0)}
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowLeft size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label="הזז אובייקט ימינה"
                    disabled={!canEdit || selectedObject.locked}
                    onClick={() => moveSelectedObject(snapEnabled ? SEATING_GRID_STEP : 10, 0)}
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowRight size={16} />
                  </button>
                </div>
              </div>
              {warnings.some(
                (warning) =>
                  warning.kind === "object_out_of_bounds" && warning.objectId === selectedObject.id,
              ) && (
                <p role="alert" className="text-destructive">
                  האובייקט חורג מגבולות הסקיצה. שנו מיקום או מידות.
                </p>
              )}
              {warnings.some(
                (warning) =>
                  warning.kind === "objects_overlap" &&
                  warning.objectIds.includes(selectedObject.id),
              ) && (
                <p role="alert" className="text-destructive">
                  האובייקט חופף לאובייקט אחר. בדקו את מיקומם בסקיצה.
                </p>
              )}
              {warnings.some(
                (warning) =>
                  warning.kind === "table_object_overlap" && warning.objectId === selectedObject.id,
              ) && (
                <p role="alert" className="text-destructive">
                  האובייקט חופף לשולחן. בדקו את מיקומם בסקיצה.
                </p>
              )}
              <div className="flex flex-wrap gap-2 border-t border-border pt-3">
                <button
                  type="button"
                  disabled={!canEdit}
                  onClick={() =>
                    commit({
                      ...plan,
                      objects: plan.objects.map((object) =>
                        object.id === selectedObject.id
                          ? { ...object, locked: !object.locked }
                          : object,
                      ),
                    })
                  }
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 disabled:opacity-40"
                >
                  {selectedObject.locked ? <Unlock size={14} /> : <Lock size={14} />}
                  {selectedObject.locked ? "פתח" : "נעל"}
                </button>
                <button
                  type="button"
                  disabled={!canEdit}
                  onClick={() => {
                    const id = newSecureUuid();
                    commit({
                      ...plan,
                      objects: [
                        ...plan.objects,
                        {
                          ...selectedObject,
                          id,
                          label: `${selectedObject.label} עותק`,
                          ...placeObject(selectedObject.x + 30, selectedObject.y + 30),
                          locked: false,
                        },
                      ],
                    });
                    selectItem(`object:${id}`);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 disabled:opacity-40"
                >
                  <Copy size={14} /> שכפל
                </button>
                <button
                  type="button"
                  disabled={!canEdit || selectedObject.locked}
                  onClick={() => {
                    commit({
                      ...plan,
                      objects: plan.objects.filter((object) => object.id !== selectedObject.id),
                    });
                    clearSelection();
                  }}
                  className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-1.5 text-destructive disabled:opacity-40"
                >
                  <Trash2 size={14} /> מחק
                </button>
              </div>
            </div>
          ) : !selected ? (
            <p className="text-sm text-muted-foreground">
              בחרו שולחן או אובייקט בסקיצה. במגע אפשר לגרור ובשתי אצבעות לשנות זום ולהזיז את התצוגה;
              במקלדת בחרו עם Enter ושנו מיקום עם החצים כאן.
            </p>
          ) : (
            <div className="space-y-3 text-sm">
              <label className="block">
                מספר השולחן
                <input
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={tableNumberDraft}
                  disabled={!canEdit || selected.locked}
                  onChange={(event) => setTableNumberDraft(event.target.value)}
                  onBlur={saveTableNumber}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
                />
              </label>
              <label className="block">
                שם השולחן (לא חובה)
                <input
                  value={selected.name}
                  disabled={!canEdit || selected.locked}
                  onChange={(event) => editSelected({ name: event.target.value })}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
                />
              </label>
              <label className="block">
                קיבולת
                <input
                  type="number"
                  min="1"
                  value={selected.capacity}
                  disabled={!canEdit || selected.locked || !!selected.seatsBySide}
                  onChange={(event) => {
                    try {
                      commit(changeTableCapacity(plan, selected.id, Number(event.target.value)));
                    } catch (reason) {
                      setError(reason instanceof Error ? reason.message : "קיבולת לא תקינה");
                    }
                  }}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
                />
              </label>
              {selected.shape === "rectangle" && (
                <TableSideEditor
                  key={JSON.stringify([
                    currentDraft.id,
                    selected.id,
                    selected.capacity,
                    selected.seatsBySide,
                    selected.locked,
                    canEdit,
                  ])}
                  table={selected}
                  disabled={!canEdit || selected.locked}
                  occupied={seated.get(selected.id) ?? 0}
                  highestSeat={selectedAssignments.reduce(
                    (max, a) => Math.max(max, a.seatNumber ?? 0),
                    0,
                  )}
                  onApply={(capacity, sides) =>
                    commit(changeTableCapacity(plan, selected.id, capacity, sides))
                  }
                />
              )}
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  {selected.shape === "round"
                    ? "קוטר"
                    : selected.shape === "square"
                      ? "צלע"
                      : "רוחב"}{" "}
                  ({hall.unit === "m" ? "מ׳" : "רגל"})
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    inputMode="decimal"
                    value={dimensionDraft.width}
                    disabled={!canEdit || selected.locked}
                    onChange={(event) =>
                      setDimensionDraft((current) => ({ ...current, width: event.target.value }))
                    }
                    onBlur={() => saveTableDimension("width")}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                  />
                </label>
                {selected.shape === "rectangle" && (
                  <label className="block">
                    עומק ({hall.unit === "m" ? "מ׳" : "רגל"})
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      inputMode="decimal"
                      value={dimensionDraft.depth}
                      disabled={!canEdit || selected.locked}
                      onChange={(event) =>
                        setDimensionDraft((current) => ({ ...current, depth: event.target.value }))
                      }
                      onBlur={() => saveTableDimension("depth")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.currentTarget.blur();
                      }}
                      className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                    />
                  </label>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                שינוי מידות אינו מזיז את השולחן או את השיבוצים. חריגה מגבולות האולם תסומן בסקיצה.
              </p>
              <label className="block">
                אזור באולם (לא חובה)
                <input
                  value={metadataDraft.zone}
                  disabled={!canEdit || selected.locked}
                  onChange={(event) =>
                    setMetadataDraft((current) => ({ ...current, zone: event.target.value }))
                  }
                  onBlur={saveTableMetadata}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                  placeholder="למשל: משפחת הכלה"
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                />
              </label>
              <label className="block">
                הערות לשולחן (לא חובה)
                <textarea
                  value={metadataDraft.notes}
                  disabled={!canEdit || selected.locked}
                  onChange={(event) =>
                    setMetadataDraft((current) => ({ ...current, notes: event.target.value }))
                  }
                  onBlur={saveTableMetadata}
                  rows={3}
                  placeholder="מידע פנימי לתכנון ההושבה"
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-50"
                />
              </label>
              <label className="block">
                זווית סיבוב
                <input
                  type="range"
                  min="0"
                  max="350"
                  step="10"
                  value={selected.rotation}
                  disabled={!canEdit || selected.locked}
                  onChange={(event) => editSelected({ rotation: Number(event.target.value) })}
                  className="mt-1 w-full"
                />
                {selected.rotation}°
              </label>
              <div>
                <p className="mb-1">מיקום</p>
                <div className="flex flex-wrap gap-2">
                  <button
                    disabled={!canEdit || selected.locked}
                    onClick={() => moveSelected(0, snapEnabled ? -SEATING_GRID_STEP : -10)}
                    aria-label="הזז למעלה"
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowUp size={16} />
                  </button>
                  <button
                    disabled={!canEdit || selected.locked}
                    onClick={() => moveSelected(0, snapEnabled ? SEATING_GRID_STEP : 10)}
                    aria-label="הזז למטה"
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowDown size={16} />
                  </button>
                  <button
                    disabled={!canEdit || selected.locked}
                    onClick={() => moveSelected(snapEnabled ? -SEATING_GRID_STEP : -10, 0)}
                    aria-label="הזז שמאלה"
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowLeft size={16} />
                  </button>
                  <button
                    disabled={!canEdit || selected.locked}
                    onClick={() => moveSelected(snapEnabled ? SEATING_GRID_STEP : 10, 0)}
                    aria-label="הזז ימינה"
                    className="rounded border border-border p-2 disabled:opacity-40"
                  >
                    <ArrowRight size={16} />
                  </button>
                </div>
              </div>
              <p>
                תפוסה: {seated.get(selected.id) ?? 0} מתוך {selected.capacity}. פנויים:{" "}
                {Math.max(0, selected.capacity - (seated.get(selected.id) ?? 0))}. מצב:{" "}
                {
                  OCCUPANCY_PRESENTATION[
                    seatingOccupancyState(seated.get(selected.id) ?? 0, selected.capacity)
                  ].label
                }
                .
              </p>
              {canViewGuests && !guestSource.loading && !guestSource.error && (
                <SeatDiagram
                  table={selected}
                  assignments={selectedAssignments}
                  guestNames={guestNames}
                  memberNames={memberDataReady ? memberNames : {}}
                />
              )}
              <div className="space-y-2 border-t border-border pt-3">
                <h3 className="font-semibold">שיבוץ קבוצות הזמנה</h3>
                {!canViewGuests ? (
                  <p className="text-muted-foreground">
                    אין הרשאת צפייה במוזמנים; שיבוץ אינו זמין.
                  </p>
                ) : guestSource.loading ? (
                  <p className="text-muted-foreground">טוענים מוזמנים...</p>
                ) : guestSource.error ? (
                  <div role="alert">
                    <p>{guestSource.error}</p>
                    <button
                      type="button"
                      onClick={() => void refreshSeatingSources()}
                      className="underline"
                    >
                      נסו שוב
                    </button>
                  </div>
                ) : guestSource.allGuests.length === 0 ? (
                  <p className="text-muted-foreground">אין קבוצות הזמנה לשיבוץ.</p>
                ) : (
                  <>
                    <div className="space-y-2 rounded-lg border border-border bg-background p-3">
                      <label className="block">
                        הצגת מועמדים לשיבוץ
                        <select
                          value={candidateMode}
                          onChange={(event) => {
                            const mode = event.target.value as SeatingCandidateMode;
                            setCandidateMode(mode);
                            setSelectedGuestId("");
                            setSelectedBulkGuestIds([]);
                            setSelectedMemberId("");
                            setGuestCount(1);
                            if (mode === "category") setCandidateCategory(categoryOptions[0] ?? "");
                            if (mode === "side") setCandidateSide(sideOptions[0] ?? "");
                          }}
                          className="mt-1 w-full rounded-lg border border-border bg-card px-2 py-2"
                        >
                          <option value="all">כל המוזמנים</option>
                          <option value="confirmed" disabled={!canViewRsvp}>
                            אישרו הגעה
                          </option>
                          <option value="awaiting" disabled={!canViewRsvp}>
                            ממתינים לתשובה
                          </option>
                          <option value="unassigned">טרם שובצו במלואם</option>
                          <option value="category" disabled={!categoryOptions.length}>
                            לפי קטגוריה
                          </option>
                          <option value="side" disabled={!sideOptions.length}>
                            לפי צד
                          </option>
                        </select>
                      </label>
                      {candidateMode === "category" && (
                        <label className="block">
                          קטגוריה
                          <select
                            value={candidateCategory}
                            onChange={(event) => {
                              setCandidateCategory(event.target.value);
                              setSelectedGuestId("");
                              setSelectedBulkGuestIds([]);
                              setSelectedMemberId("");
                              setGuestCount(1);
                            }}
                            className="mt-1 w-full rounded-lg border border-border bg-card px-2 py-2"
                          >
                            {categoryOptions.map((value) => (
                              <option key={value} value={value}>
                                {value}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {candidateMode === "side" && (
                        <label className="block">
                          צד
                          <select
                            value={candidateSide}
                            onChange={(event) => {
                              setCandidateSide(event.target.value);
                              setSelectedGuestId("");
                              setSelectedBulkGuestIds([]);
                              setSelectedMemberId("");
                              setGuestCount(1);
                            }}
                            className="mt-1 w-full rounded-lg border border-border bg-card px-2 py-2"
                          >
                            {sideOptions.map((value) => (
                              <option key={value} value={value}>
                                {value}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {!canViewRsvp && (
                        <p className="text-xs text-muted-foreground">
                          סינון לפי אישורי הגעה דורש הרשאת RSVP. שאר המסננים זמינים.
                        </p>
                      )}
                      {requiresRsvp && canViewRsvp && rsvpSource.loading && (
                        <p role="status">טוענים נתוני אישורי הגעה לסינון...</p>
                      )}
                      {requiresRsvp && (
                        <p className="text-xs text-muted-foreground">
                          סטטוס RSVP הוא ברמת קבוצת הזמנה; אין כאן אישור אישי לכל משתתף.
                        </p>
                      )}
                      {requiresRsvp &&
                        canViewRsvp &&
                        (rsvpSource.error || rsvpSource.rowsRefreshError) && (
                          <div role="alert" className="text-destructive">
                            <p>נתוני אישורי ההגעה לא נטענו. אי אפשר לסנן לפיהם כרגע.</p>
                            <button
                              type="button"
                              onClick={refreshGuestsAndRsvp}
                              className="underline"
                            >
                              נסו שוב
                            </button>
                          </div>
                        )}
                      {missingRsvpCount > 0 && (
                        <p role="status" className="text-xs text-destructive">
                          {missingRsvpCount} קבוצות חסרות בתשובת RSVP ולכן אינן מסווגות במסנן זה.
                        </p>
                      )}
                      <p className="text-xs text-muted-foreground" aria-live="polite">
                        {requiresRsvp && !rsvpReady
                          ? "המסנן ממתין לנתוני RSVP"
                          : `${candidateGuests.length} קבוצות מתאימות. שיבוצים קיימים נשארים מוצגים.`}
                      </p>
                    </div>
                    {canEdit && !selected.locked && (
                      <div className="space-y-2">
                        <label className="block">
                          קבוצת הזמנה
                          <select
                            data-seating-guest
                            value={selectedCandidateId}
                            onChange={(event) => {
                              setSelectedGuestId(event.target.value);
                              setGuestCount(1);
                            }}
                            className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-2"
                          >
                            <option value="">בחרו קבוצה</option>
                            {candidateGuests.map((guest) => {
                              const free = remainingSeatingCandidateCount(
                                guest,
                                assignedByGroup.get(guest.id) ?? 0,
                                candidateMode,
                                candidateResponses,
                              );
                              return (
                                <option key={guest.id} value={guest.id} disabled={free === 0}>
                                  {guest.full_name} · {free}{" "}
                                  {candidateMode === "confirmed"
                                    ? "מאשרים זמינים לשיבוץ"
                                    : "טרם שובצו"}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                        {candidateGuests.length === 0 && !guestSource.loading && (
                          <p className="text-xs text-muted-foreground">
                            אין קבוצות הזמנה במסנן הנוכחי.
                          </p>
                        )}
                        <label className="block">
                          מספר אנשים מהקבוצה
                          <input
                            type="number"
                            min="1"
                            max={candidateRemaining || 1}
                            value={guestCount}
                            disabled={!selectedCandidateId || candidateRemaining === 0}
                            onChange={(event) => setGuestCount(Number(event.target.value))}
                            className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-2"
                          />
                        </label>
                        {selectedCandidateId && (
                          <p className="text-xs text-muted-foreground">
                            אפשר לשבץ כעת עד {candidateRemaining} נוספים מהקבוצה
                            {candidateMode === "confirmed" ? " לפי מספר המאשרים." : "."}
                          </p>
                        )}
                        {selectedCandidateId && guestCount > candidateRemaining && (
                          <p role="alert" className="text-xs text-destructive">
                            הכמות שבחרתם גבוהה ממספר המקומות הזמינים במסנן.
                          </p>
                        )}
                        <button
                          type="button"
                          onClick={assignGuest}
                          disabled={
                            !guestDataReady ||
                            !selectedCandidateId ||
                            candidateRemaining === 0 ||
                            !Number.isSafeInteger(guestCount) ||
                            guestCount < 1 ||
                            guestCount > candidateRemaining
                          }
                          className="rounded-lg bg-gold/20 px-3 py-2 font-semibold ring-1 ring-gold/40 disabled:opacity-40"
                        >
                          שבצו לשולחן
                        </button>
                        <fieldset className="space-y-2 rounded-lg border border-border bg-background p-3">
                          <legend className="px-1 font-semibold">שיבוץ כמה קבוצות יחד</legend>
                          <p className="text-xs text-muted-foreground">
                            כל קבוצה שנבחרה תשובץ עם כל המקומות שעדיין זמינים לה במסנן הנוכחי.
                          </p>
                          <div className="max-h-44 space-y-1 overflow-y-auto">
                            {bulkCandidates.map((guest) => {
                              const remaining = remainingSeatingCandidateCount(
                                guest,
                                assignedByGroup.get(guest.id) ?? 0,
                                candidateMode,
                                candidateResponses,
                              );
                              return (
                                <label
                                  key={guest.id}
                                  className="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-secondary"
                                >
                                  <input
                                    type="checkbox"
                                    checked={selectedBulkGuestIdSet.has(guest.id)}
                                    onChange={(event) =>
                                      setSelectedBulkGuestIds((current) =>
                                        event.target.checked
                                          ? [...current, guest.id]
                                          : current.filter((id) => id !== guest.id),
                                      )
                                    }
                                  />
                                  <span>
                                    {guest.full_name} · {remaining} מקומות זמינים
                                  </span>
                                </label>
                              );
                            })}
                            {bulkCandidates.length === 0 && (
                              <p className="text-xs text-muted-foreground">
                                אין קבוצות פנויות במסנן הנוכחי.
                              </p>
                            )}
                          </div>
                          {selectedBulkGuestIds.length > 0 && (
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span>
                                {selectedBulkGuestIds.length} קבוצות · {bulkPeopleCount} אנשים
                                לשיבוץ
                              </span>
                              <button
                                type="button"
                                className="underline"
                                onClick={() => setSelectedBulkGuestIds([])}
                              >
                                נקו בחירה
                              </button>
                            </div>
                          )}
                          {bulkSelectionStale && (
                            <p role="alert" className="text-xs text-destructive">
                              הבחירה כוללת קבוצה שכבר אינה זמינה במסנן. נקו את הבחירה ונסו שוב.
                            </p>
                          )}
                          {selected &&
                            bulkPeopleCount >
                              selected.capacity - (seated.get(selected.id) ?? 0) && (
                              <p role="alert" className="text-xs text-destructive">
                                אין מספיק מקומות פנויים בשולחן לכל הקבוצות שנבחרו.
                              </p>
                            )}
                          <button
                            type="button"
                            onClick={assignSelectedGroups}
                            disabled={
                              !guestDataReady ||
                              selectedBulkGuestIds.length === 0 ||
                              bulkSelectionStale ||
                              bulkPeopleCount > selected.capacity - (seated.get(selected.id) ?? 0)
                            }
                            className="rounded-lg bg-gold/20 px-3 py-2 font-semibold ring-1 ring-gold/40 disabled:opacity-40"
                          >
                            שבצו את הקבוצות שנבחרו
                          </button>
                        </fieldset>
                      </div>
                    )}
                    {memberSource.loading ? (
                      <p className="text-muted-foreground">טוענים פירוט אישי לשיבוץ למושב...</p>
                    ) : memberSource.error ? (
                      <div role="alert" className="text-destructive">
                        <p>פירוט המשתתפים לא נטען; שיבוץ אישי למושב אינו זמין כרגע.</p>
                        <button
                          type="button"
                          onClick={() => void refreshSeatingSources()}
                          className="underline"
                        >
                          נסו שוב
                        </button>
                      </div>
                    ) : (
                      canEdit &&
                      !selected.locked && (
                        <div className="space-y-2 border-t border-border pt-3">
                          <h4 className="font-semibold">שיבוץ משתתף אישי</h4>
                          <label className="block">
                            משתתף
                            <select
                              value={selectedCandidateMemberId}
                              onChange={(event) => setSelectedMemberId(event.target.value)}
                              className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-2"
                            >
                              <option value="">בחרו משתתף</option>
                              {availableMembers.map((member) => (
                                <option key={member.id} value={member.id}>
                                  {member.full_name?.trim() || "משתתף ללא שם"} ·{" "}
                                  {
                                    guestSource.allGuests.find(
                                      (guest) => guest.id === member.guest_id,
                                    )?.full_name
                                  }
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="block">
                            מושב מסוים (לא חובה)
                            {selected.capacity > SEATING_SEAT_VISUAL_LIMIT ? (
                              <input
                                type="number"
                                inputMode="numeric"
                                min="1"
                                max={selected.capacity}
                                step="1"
                                value={seatDraft}
                                onChange={(event) =>
                                  setSeatChoice({
                                    tableId: selected.id,
                                    capacity: selected.capacity,
                                    number: event.target.value,
                                  })
                                }
                                placeholder="שיבוץ לשולחן בלבד"
                                className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-2"
                              />
                            ) : (
                              <select
                                value={selectedSeatNumber}
                                onChange={(event) =>
                                  setSeatChoice({
                                    tableId: selected.id,
                                    capacity: selected.capacity,
                                    number: event.target.value,
                                  })
                                }
                                className="mt-1 w-full rounded-lg border border-border bg-background px-2 py-2"
                              >
                                <option value="">שיבוץ לשולחן בלבד</option>
                                {Array.from({ length: selected.capacity }, (_, index) => index + 1)
                                  .filter((seat) => !reservedSeats.has(seat))
                                  .map((seat) => (
                                    <option key={seat} value={seat}>
                                      מושב {seat}
                                    </option>
                                  ))}
                              </select>
                            )}
                          </label>
                          <button
                            type="button"
                            onClick={assignNamedMember}
                            disabled={!memberDataReady || !selectedCandidateMemberId}
                            className="rounded-lg bg-gold/20 px-3 py-2 font-semibold ring-1 ring-gold/40 disabled:opacity-40"
                          >
                            שבצו משתתף
                          </button>
                        </div>
                      )
                    )}
                    <ul className="space-y-2" aria-label="שיבוצים לשולחן">
                      {selectedAssignments.map((assignment) => {
                        const guest = guestSource.allGuests.find(
                          (item) => item.id === assignment.guestId,
                        );
                        const member =
                          assignment.memberId && !memberSource.error && !memberSource.loading
                            ? memberSource.members.find((item) => item.id === assignment.memberId)
                            : null;
                        const placeName = member?.full_name?.trim() || guest?.full_name || "משתתף";
                        const seatLabel =
                          assignment.count > 1
                            ? `מושב לאחד מבני הקבוצה ${placeName}`
                            : `מושב עבור ${placeName}`;
                        return (
                          <li
                            key={assignment.id}
                            tabIndex={-1}
                            data-seating-assignment={assignment.id}
                            className="min-w-0 rounded-lg bg-secondary/60 p-2 focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-primary-deep"
                          >
                            <p>
                              {assignment.memberId
                                ? member?.full_name?.trim() || "משתתף אישי שאינו זמין ברשימה"
                                : (guest?.full_name ?? "קבוצה שכבר אינה ברשימה")}{" "}
                              · {assignment.count} {assignment.count === 1 ? "מקום" : "מקומות"}
                              {assignment.seatNumber ? ` · מושב ${assignment.seatNumber}` : ""}
                            </p>
                            {canEdit && !selected.locked && (
                              <div className="mt-2 flex flex-wrap gap-2">
                                {guestDataReady &&
                                  guest &&
                                  (!assignment.memberId || memberDataReady) &&
                                  (selected.capacity > SEATING_SEAT_VISUAL_LIMIT ? (
                                    <LargeTableSeatEditor
                                      key={`${selected.id}:${assignment.id}:${assignment.count}:${assignment.seatNumber}:${selected.capacity}`}
                                      capacity={selected.capacity}
                                      label={seatLabel}
                                      seatNumber={assignment.seatNumber}
                                      onSave={(seat) => changeSeat(assignment.id, seat)}
                                    />
                                  ) : (
                                    <select
                                      aria-label={seatLabel}
                                      value={assignment.seatNumber ?? ""}
                                      onChange={(event) =>
                                        changeSeat(assignment.id, event.target.value)
                                      }
                                      className="rounded border border-border bg-background px-2 py-1"
                                    >
                                      <option value="">
                                        {assignment.count > 1
                                          ? "מספור מקום אחד בקבוצה"
                                          : "ללא מושב מסוים"}
                                      </option>
                                      {assignment.seatNumber !== null &&
                                        (!Number.isSafeInteger(assignment.seatNumber) ||
                                          assignment.seatNumber < 1 ||
                                          assignment.seatNumber > selected.capacity) && (
                                          <option value={assignment.seatNumber} disabled>
                                            מושב {assignment.seatNumber} · מחוץ לקיבולת
                                          </option>
                                        )}
                                      {Array.from(
                                        { length: selected.capacity },
                                        (_, index) => index + 1,
                                      )
                                        .filter(
                                          (seat) =>
                                            seat === assignment.seatNumber ||
                                            !reservedSeats.has(seat),
                                        )
                                        .map((seat) => (
                                          <option key={seat} value={seat}>
                                            מושב {seat}
                                          </option>
                                        ))}
                                    </select>
                                  ))}
                                <select
                                  aria-label={`העבר את ${guest?.full_name ?? "הקבוצה"} לשולחן`}
                                  value={selected.id}
                                  disabled={
                                    !guestDataReady || (!!assignment.memberId && !memberDataReady)
                                  }
                                  onChange={(event) =>
                                    moveAssignment(assignment.id, event.target.value)
                                  }
                                  className="min-w-0 rounded border border-border bg-background px-2 py-1"
                                >
                                  {plan.tables.map((table) => (
                                    <option key={table.id} value={table.id} disabled={table.locked}>
                                      {seatingTableLabel(table)}
                                    </option>
                                  ))}
                                </select>
                                {assignment.memberId && memberDataReady && (
                                  <button
                                    type="button"
                                    onClick={() => changePlaceMember(assignment, null)}
                                    className="min-h-11 rounded border border-border px-2 py-1"
                                  >
                                    הסרת השם בלבד
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => removeAssignment(assignment.id)}
                                  className="rounded border border-destructive/40 px-2 py-1 text-destructive"
                                >
                                  הסר שיבוץ
                                </button>
                              </div>
                            )}
                            {canEdit &&
                              memberDataReady &&
                              guest &&
                              !selected.locked &&
                              (!isMobile || showMobileSheet) &&
                              assignment.memberId === null && (
                                <ExistingPlaceMember
                                  key={`${currentDraft.id}:${assignment.id}:${assignment.count}`}
                                  group={guest.full_name}
                                  members={(memberSource.membersByGuest[guest.id] ?? []).filter(
                                    (person) =>
                                      person.full_name?.trim() && !assignedMemberIds.has(person.id),
                                  )}
                                  onAssign={(id) => changePlaceMember(assignment, id)}
                                />
                              )}
                            {canEdit &&
                              !selected.locked &&
                              (!isMobile || showMobileSheet) &&
                              assignment.memberId === null &&
                              assignment.seatNumber === null &&
                              assignment.count > 1 &&
                              guest && (
                                <GroupPlacesEditor
                                  key={`${currentDraft.id}:${selected.id}:${assignment.id}:${assignment.count}`}
                                  count={assignment.count}
                                  sourceId={selected.id}
                                  tables={plan.tables}
                                  occupied={seated}
                                  disabled={!guestDataReady}
                                  onApply={(count, destination) => {
                                    const next = splitSeatingAssignment(
                                      plan,
                                      guestSizes,
                                      assignment.id,
                                      count,
                                      destination
                                        ? { id: newSecureUuid(), tableId: destination }
                                        : null,
                                    );
                                    pendingAssignmentFocus.current = assignment.id;
                                    commit(next);
                                  }}
                                />
                              )}
                          </li>
                        );
                      })}
                    </ul>
                    {!selectedAssignments.length && (
                      <p className="text-muted-foreground">עדיין אין שיבוצים בשולחן.</p>
                    )}
                  </>
                )}
              </div>
              {warnings.some(
                (warning) => warning.kind === "over_capacity" && warning.tableId === selected.id,
              ) && (
                <p role="alert" className="text-destructive">
                  השולחן חורג מהקיבולת. השיבוצים נשמרו לטיפול.
                </p>
              )}
              {warnings.some(
                (warning) => warning.kind === "invalid_seat" && warning.tableId === selected.id,
              ) && (
                <p role="alert" className="text-destructive">
                  קיימים שיבוצים למספרי מושבים שחורגים מקיבולת השולחן המעודכנת. השיבוצים נשמרו; בחרו
                  מושב תקין או הסירו מספר מושב.
                </p>
              )}
              {outOfBoundsTables.some((warning) => warning.tableId === selected.id) && (
                <p role="alert" className="text-destructive">
                  השולחן חורג מגבולות האולם. הזיזו אותו פנימה או שנו את זווית הסיבוב.
                </p>
              )}
              {warnings.some(
                (warning) =>
                  warning.kind === "tables_overlap" && warning.tableIds.includes(selected.id),
              ) && (
                <p role="alert" className="text-destructive">
                  השולחן חופף לשולחן אחר. בדקו את מיקומם בסקיצה.
                </p>
              )}
              {warnings.some(
                (warning) =>
                  warning.kind === "table_object_overlap" && warning.tableId === selected.id,
              ) && (
                <p role="alert" className="text-destructive">
                  השולחן חופף לאובייקט באולם. בדקו את מיקומם בסקיצה.
                </p>
              )}
              {warnings.some((warning) => warning.kind === "group_over_assigned") && (
                <p role="alert" className="text-destructive">
                  מספר המשובצים בקבוצה אחת או יותר חורג מגודל הקבוצה המעודכן. השיבוצים נשמרו לבדיקה.
                </p>
              )}
              <div className="flex flex-wrap gap-2 border-t border-border pt-3">
                <button
                  type="button"
                  disabled={!canEdit}
                  onClick={() =>
                    commit({
                      ...plan,
                      tables: plan.tables.map((table) =>
                        table.id === selected.id ? { ...table, locked: !table.locked } : table,
                      ),
                    })
                  }
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 disabled:opacity-40"
                >
                  {selected.locked ? <Unlock size={14} /> : <Lock size={14} />}
                  {selected.locked ? "פתח" : "נעל"}
                </button>
                <button
                  type="button"
                  disabled={!canEdit}
                  onClick={() => {
                    const id = newSecureUuid();
                    try {
                      const number = nextSeatingTableNumber(plan.tables);
                      const duplicate: SeatingTable = {
                        ...selected,
                        id,
                        number,
                        name:
                          selected.name && selected.name !== `שולחן ${selected.number}`
                            ? `${selected.name} עותק`
                            : "",
                        x: selected.x + 30,
                        y: selected.y + 30,
                        locked: false,
                      };
                      const position = findVacantTablePosition(
                        plan,
                        duplicate,
                        duplicate,
                        snapEnabled,
                      );
                      commit({ ...plan, tables: [...plan.tables, { ...duplicate, ...position }] });
                      selectItem(`table:${id}`);
                    } catch (reason) {
                      setError(
                        reason instanceof Error ? reason.message : "לא ניתן לשכפל שולחן באולם הזה",
                      );
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 disabled:opacity-40"
                >
                  <Copy size={14} /> שכפל
                </button>
                <button
                  type="button"
                  disabled={!canEdit || selected.locked || selectedAssignments.length > 0}
                  onClick={() => {
                    commit({
                      ...plan,
                      tables: plan.tables.filter((table) => table.id !== selected.id),
                    });
                    clearSelection();
                  }}
                  className="inline-flex items-center gap-1 rounded border border-destructive/40 px-2 py-1.5 text-destructive disabled:opacity-40"
                >
                  <Trash2 size={14} /> מחק
                </button>
              </div>
              {selectedAssignments.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  כדי למחוק שולחן, הסירו קודם את השיבוצים שלו.
                </p>
              )}
            </div>
          )}
          {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
        </aside>
      </div>
      <section aria-label="סיכום הושבה" className="mt-4 space-y-2 print:hidden">
        <div className="grid grid-cols-2 gap-2 rounded-xl bg-card p-3 text-sm ring-1 ring-border sm:grid-cols-4">
          <p>
            <strong className="block text-lg">{seatingSummary.tableCount}</strong> שולחנות
          </p>
          <p>
            <strong className="block text-lg">{seatingSummary.seatCapacity}</strong> מקומות ישיבה
          </p>
          <p>
            <strong className="block text-lg">{seatingSummary.occupiedPlaces}</strong> משובצים
          </p>
          <p>
            <strong className="block text-lg">{seatingSummary.vacantPlaces}</strong> מקומות פנויים
          </p>
          {seatingSummary.guests && (
            <>
              <p>
                <strong className="block text-lg">{seatingSummary.guests.invited}</strong> מוזמנים
              </p>
              <p>
                <strong className="block text-lg">{seatingSummary.guests.unseated}</strong> טרם
                שובצו
              </p>
            </>
          )}
        </div>
        {canViewGuests && !layoutError && !currentDraft.conflict && (
          <div className="divide-y divide-border rounded-xl bg-card ring-1 ring-border">
            {canViewRsvp && seatingReview("confirmed", "summary")}
            {seatingReview("unassigned", "summary")}
          </div>
        )}
        {!seatingSummary.guests && (
          <p role="status" className="text-xs text-muted-foreground">
            {!canViewGuests
              ? "נתוני מוזמנים אינם זמינים ללא הרשאת צפייה."
              : guestSource.error
                ? "נתוני מוזמנים לא נטענו; סיכום המוזמנים והשיבוצים אינו זמין."
                : "טוענים את המוזמנים לסיכום השיבוצים..."}
          </p>
        )}
        {seatingSummary.emptyTableIds.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {seatingSummary.emptyTableIds.length} שולחנות ריקים בטיוטה.
          </p>
        )}
        {seatingSummary.guests && seatingSummary.guests.seatShortage > 0 && (
          <p role="alert" className="text-sm text-destructive">
            חסרים {seatingSummary.guests.seatShortage} מקומות אם כל המוזמנים יגיעו.
          </p>
        )}
        {seatingSummary.guests && seatingSummary.guests.splitGuestIds.length > 0 && (
          <p role="status" className="text-sm text-amber-800">
            {seatingSummary.guests.splitGuestIds.length} קבוצות פוצלו בין שולחנות. בדקו את השיבוץ
            לפני האירוע.
          </p>
        )}
        {seatingSummary.assignmentsWithoutTable > 0 && (
          <p role="alert" className="text-sm text-destructive">
            {seatingSummary.assignmentsWithoutTable} שיבוצים מפנים לשולחן שאינו בטיוטה.
          </p>
        )}
        {seatingSummary.guests && seatingSummary.guests.assignmentsWithoutGuest > 0 && (
          <p role="alert" className="text-sm text-destructive">
            {seatingSummary.guests.assignmentsWithoutGuest} שיבוצים מפנים לקבוצה שאינה ברשימת
            המוזמנים הנוכחית.
          </p>
        )}
        {overlapWarnings.length > 0 && (
          <p role="alert" className="text-sm text-destructive">
            {overlapWarnings.length} זוגות פריטים חופפים בסקיצה.
          </p>
        )}
        {warnings.length > 0 && (
          <p role="alert" className="text-sm text-destructive">
            {warnings.length} חריגות שיבוץ או מיקום דורשות בדיקה. השיבוצים לא השתנו אוטומטית.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {plan.objects.length} אובייקטים · {layoutState.drafts.length} חלופות · הסקיצה אינה תוכנית
          הנדסית מאושרת של האולם.
        </p>
      </section>
      {canViewRsvp && (
        <section aria-label="התאמת הושבה לאישורי הגעה" className="mt-2 print:hidden">
          {rsvpReconciliation ? (
            <>
              <p className="text-sm" aria-live="polite">
                {rsvpReconciliation.groupsWithoutRsvp > 0 ||
                rsvpReconciliation.groupsWithUnknownCount > 0
                  ? rsvpReconciliation.confirmedUnseated > 0
                    ? `לפחות ${rsvpReconciliation.confirmedUnseated} אישרו הגעה וטרם שובצו`
                    : "עדיין אין ספירה מלאה של המאשרים שטרם שובצו"
                  : `${rsvpReconciliation.confirmedUnseated} אישרו הגעה וטרם שובצו`}
              </p>
              {rsvpReconciliation.groupsWithoutRsvp > 0 && (
                <p className="text-xs text-muted-foreground">
                  {rsvpReconciliation.groupsWithoutRsvp} קבוצות ללא רשומת RSVP אינן נכללות בסיכום
                  המאשרים.
                </p>
              )}
              {rsvpReconciliation.groupsWithUnknownCount > 0 && (
                <p role="status" className="text-xs text-destructive">
                  {rsvpReconciliation.groupsWithUnknownCount === 1
                    ? "קבוצה אחת הושמטה מהסיכום ומהמסננים של אישורי ההגעה כי הנתונים אינם תואמים."
                    : `${rsvpReconciliation.groupsWithUnknownCount} קבוצות הושמטו מהסיכום ומהמסננים של אישורי ההגעה כי הנתונים אינם תואמים.`}{" "}
                  <button type="button" className="underline" onClick={refreshGuestsAndRsvp}>
                    רענון מוזמנים ואישורים
                  </button>
                </p>
              )}
              {rsvpReconciliation.conflicts.length > 0 && (
                <div
                  role="alert"
                  className="mt-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
                >
                  <p className="font-medium">
                    {rsvpReconciliation.conflicts.length === 1
                      ? "לקבוצה אחת שובצו יותר מקומות ממספר המאשרים"
                      : `ל־${rsvpReconciliation.conflicts.length} קבוצות שובצו יותר מקומות ממספר המאשרים`}
                  </p>
                  <ul className="mt-2 space-y-2">
                    {rsvpReconciliation.conflicts.map((conflict) => (
                      <li key={conflict.guestId} className="break-words">
                        <p>
                          {guestNames[conflict.guestId] ?? "קבוצה ללא שם"}: {conflict.seated} שובצו,{" "}
                          {conflict.confirmed} אישרו ({conflict.excess} מעבר למספר המאשרים)
                        </p>
                        <div className="mt-1 flex flex-wrap gap-2">
                          {conflictTargets
                            .get(conflict.guestId)
                            ?.map(({ table, count, assignmentId }) => (
                              <button
                                key={table.id}
                                type="button"
                                aria-label={`הצגת השיבוץ של ${guestNames[conflict.guestId] ?? "הקבוצה"} בשולחן ${table.number}`}
                                className="min-h-11 max-w-full rounded-xl border border-border bg-card px-3 text-start text-sm text-foreground hover:bg-secondary"
                                onClick={() => {
                                  pendingAssignmentFocus.current = assignmentId;
                                  selectItem(`table:${table.id}`);
                                  if (isMobile) setMobileSheetOpen(true);
                                }}
                              >
                                {seatingTableLabel(table)} ·{" "}
                                {count === 1 ? "מקום אחד" : `${count} מקומות`}
                                {table.locked && " · נעול"}
                              </button>
                            ))}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2">
                    אישורי הגעה אינם משנים שיבוצים אוטומטית. בחרו שולחן לבדיקת המקומות.
                  </p>
                </div>
              )}
            </>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {guestSource.error || rsvpSource.error || rsvpSource.rowsRefreshError
                ? "סיכום המאשרים בהושבה אינו זמין כי נתוני המוזמנים או אישורי ההגעה לא נטענו."
                : "טוענים נתוני מוזמנים ואישורי הגעה לסיכום ההושבה..."}
            </p>
          )}
        </section>
      )}
      {outOfBoundsTables.length > 0 && (
        <p role="alert" className="mt-2 text-sm text-destructive print:hidden">
          {outOfBoundsTables.length} שולחנות חורגים מגבולות האולם. בחרו אותם בסקיצה לתיקון.
        </p>
      )}
      {printBlock ? (
        <p className="hidden print:block">{printBlock}</p>
      ) : (
        <SeatingPrintSheet
          key={[currentDraft.id, printPaper, printOrientation, printContent].join(":")}
          sheetRef={sheetRef}
          eventName={eventName}
          weddingDate={weddingDate}
          layoutName={currentDraft.name}
          versionLabel={printVersion}
          localPreview={!!backdrop.localFile}
          warningCount={warnings.length}
          summary={seatingSummary}
          plan={plan}
          guestNames={guestNames}
          memberNames={memberNames}
          background={background}
          paper={printPaper}
          orientation={printOrientation}
          content={printContent}
        />
      )}
    </main>
  );
}

/** The same print sheet is used by the live page and by the local PDF verification fixture. */
export function SeatingPrintSheet({
  sheetRef,
  eventName,
  weddingDate = null,
  layoutName,
  versionLabel = "טיוטה מקומית",
  localPreview = false,
  warningCount = 0,
  plan,
  summary = summarizeSeatingPlan(plan, null),
  guestNames,
  memberNames,
  background = null,
  paper = "A4",
  orientation = "landscape",
  content = "both",
}: {
  sheetRef?: React.Ref<HTMLElement>;
  eventName: string;
  weddingDate?: string | null;
  layoutName: string;
  versionLabel?: string;
  localPreview?: boolean;
  warningCount?: number;
  summary?: ReturnType<typeof summarizeSeatingPlan>;
  plan: SeatingPlan;
  guestNames: Readonly<Record<string, string>>;
  memberNames: Readonly<Record<string, string>>;
  background?: BackgroundPreview | null;
  paper?: PrintPaper;
  orientation?: PrintOrientation;
  content?: PrintContent;
}) {
  const printClipId = useId().replace(/:/g, "");
  const hall = hallForPlan(plan);
  const hallSize = hallCanvasSize(hall);
  const backgroundRect = background
    ? backgroundPlacement(
        background.imageWidth,
        background.imageHeight,
        hall,
        background.fit,
        background.scale,
      )
    : null;
  const byTable = useMemo(() => {
    const groups = new Map<string, SeatingAssignment[]>();
    for (const assignment of plan.assignments) {
      const rows = groups.get(assignment.tableId);
      if (rows) rows.push(assignment);
      else groups.set(assignment.tableId, [assignment]);
    }
    // Sort copies for the venue staff. Leave unnumbered groups in their original order.
    for (const rows of groups.values())
      rows.sort((a, b) => (a.seatNumber ?? Infinity) - (b.seatNumber ?? Infinity));
    return groups;
  }, [plan.assignments]);
  const occupied = (tableId: string) =>
    byTable.get(tableId)?.reduce((sum, assignment) => sum + assignment.count, 0) ?? 0;
  const bounds = seatingPrintBounds(plan);
  const shortLabel = (value: string, length = 13) =>
    value.length > length ? `${value.slice(0, length - 1)}…` : value;
  const formattedWeddingDate = formatPrintWeddingDate(weddingDate);
  const paperSides = paper === "A3" ? { short: 297, long: 420 } : { short: 210, long: 297 };
  const pageWidth = orientation === "landscape" ? paperSides.long : paperSides.short;
  const pageHeight = orientation === "landscape" ? paperSides.short : paperSides.long;
  const describedTables = plan.tables.filter(
    (table) =>
      table.seatsBySide || (table.name.trim() && table.name.trim() !== `שולחן ${table.number}`),
  );
  const hasSeatRanges = describedTables.some((table) => table.seatsBySide);
  const legendSpace = content === "map" && describedTables.length ? (hasSeatRanges ? 35 : 26) : 0;
  const boardHeight = Math.min(
    pageHeight - 20 - 52 - legendSpace,
    ((pageWidth - 20) * bounds.height) / bounds.width,
  );
  // The viewBox fits the entire drawing. Derive label sizes from the actual
  // paper scale, using numbers and a key when two lines no longer fit.
  const pointsPerUnit = (boardHeight / bounds.height) * (72 / 25.4);
  const compactMap = 16 * pointsPerUnit < 7;
  const minFontSize = 8 / pointsPerUnit;
  const legendTables = compactMap ? plan.tables : describedTables;
  const listColumns =
    paper === "A4" && orientation === "portrait"
      ? 1
      : paper === "A3" && orientation === "landscape"
        ? 3
        : 2;
  function seatRanges(table: SeatingTable) {
    if (!table.seatsBySide) return null;
    return (
      <p className="seating-print-sides">
        מושבים בכיוון השעון
        {table.rotation !== 0 && (
          <>
            {" "}
            לפני סיבוב של <bdi dir="ltr">{table.rotation}°</bdi>
          </>
        )}
        {seatSideRanges(table.seatsBySide).map(({ side, label, first, last }) => (
          <span key={side}>
            {" · "}
            <bdi dir="rtl">
              {label} <bdi dir="ltr">{first === last ? first : `${first}–${last}`}</bdi>
            </bdi>
          </span>
        ))}
      </p>
    );
  }
  function heading(title: string) {
    return (
      <header className="seating-print-header">
        <h2 className="seating-print-title">
          {title} · <bdi>{invitationTitle(eventName)}</bdi>
          {formattedWeddingDate && (
            <>
              {" "}
              · <bdi dir="ltr">{formattedWeddingDate}</bdi>
            </>
          )}
        </h2>
        <p className="seating-print-meta">
          <bdi>{layoutName}</bdi> · {versionLabel}
          {warningCount > 0 && <> · חריגות לבדיקה בסקיצה ובשיבוצים ({warningCount})</>}
        </p>
        <p className="seating-print-totals">
          {summary.tableCount} שולחנות · {summary.seatCapacity} מקומות ישיבה ·{" "}
          {summary.occupiedPlaces} משובצים · {summary.vacantPlaces} מקומות פנויים
        </p>
      </header>
    );
  }

  return (
    <section
      ref={sheetRef}
      className="seating-print-sheet"
      dir="rtl"
      aria-label="סקיצת אולם להדפסה"
    >
      <style>{`
        @media screen { .seating-print-sheet { display: none !important; } }
        @media print {
          @page {
            size: ${paper} ${orientation};
            margin: 10mm;
            @bottom-center { content: counter(page) " / " counter(pages); font: 9pt Arial, sans-serif; color: #475569; direction: ltr; }
          }
          html, body, #root { background: white !important; color: #17232a !important; }
          .seating-print-sheet { display: block !important; color: #17232a; font: 11pt/1.3 Arial, sans-serif; overflow-wrap: anywhere; }
          .seating-print-sheet * { box-sizing: border-box; }
          .seating-print-map-followed { break-after: page; page-break-after: always; }
          .seating-print-board { display: block; width: 100%; height: ${boardHeight}mm; margin: 2mm auto; break-inside: avoid; }
          .seating-print-header { border-bottom: 1pt solid #326e6a; padding-bottom: 2mm; margin-bottom: 2mm; break-after: avoid; break-inside: avoid; }
          .seating-print-title { margin: 0 0 1mm; font-size: 17pt; font-weight: 700; line-height: 1.15; }
          .seating-print-meta { margin: 0 0 1mm; font-size: 10pt; color: #475569; }
          .seating-print-totals { margin: 0; font-weight: 700; color: #174a46; }
          .seating-print-note { margin: 0; font-size: 9pt; color: #475569; }
          .seating-print-occupancy-legend { display: flex; flex-wrap: wrap; gap: 1mm 4mm; margin-top: 2mm; font-size: 9pt; }
          .seating-print-occupancy-legend span { display: inline-flex; align-items: center; gap: 1mm; white-space: nowrap; }
          .seating-print-table-legend { margin-top: 3mm; }
          .seating-print-table-legend h2 { margin: 0 0 1mm; font-size: 11pt; break-after: avoid; }
          .seating-print-table-legend ol { margin: 0; padding: 0; list-style: none; column-count: ${orientation === "portrait" ? 2 : 3}; column-gap: 5mm; }
          .seating-print-table-legend li { break-inside: avoid; page-break-inside: avoid; overflow-wrap: anywhere; font-size: 9pt; line-height: 1.3; }
          .seating-print-table-legend .seating-print-sides { margin: 0 0 1mm; color: #475569; }
          .seating-print-sides bdi { white-space: nowrap; }
          .seating-print-grid { display: grid; align-items: start; grid-template-columns: repeat(${listColumns}, minmax(0, 1fr)); gap: 4mm; }
          .seating-print-table { border: 1px solid #94a3b8; border-radius: 3mm; padding: 3mm; break-inside: avoid; page-break-inside: avoid; }
          .seating-print-table h3 { margin: 0 0 1mm; font-size: 12pt; color: #174a46; break-after: avoid; }
          .seating-print-table p { margin: 0; font-size: 10pt; color: #475569; }
          .seating-print-table ul { margin: 1mm 0 0; padding: 0; list-style: none; }
          .seating-print-table li { display: flex; gap: 3mm; align-items: baseline; break-inside: avoid; overflow-wrap: anywhere; line-height: 1.35; }
          .seating-print-place { min-width: 17mm; flex: none; font-size: 10pt; font-weight: bold; color: #174a46; }
          .seating-print-objects { margin-top: 5mm; break-inside: avoid; }
        }
      `}</style>
      {content !== "list" && (
        <div
          className={
            content === "both"
              ? "seating-print-map-page seating-print-map-followed"
              : "seating-print-map-page"
          }
        >
          {heading("סקיצת אולם")}
          <p className="seating-print-note">
            {hall.shape === "rectangle" ? "אולם מלבני" : "אולם אליפטי"} ·{" "}
            <bdi dir="ltr">
              {hallDisplayLength(hall.widthMeters, hall.unit)} ×{" "}
              {hallDisplayLength(hall.lengthMeters, hall.unit)}
            </bdi>{" "}
            {hall.unit === "m" ? "מטרים" : "רגל"} · הסקיצה אינה תוכנית הנדסית מאושרת.
            {localPreview && " תמונת הרקע מוצגת מהמכשיר בלבד."}
          </p>
          <svg
            className="seating-print-board"
            viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="מפת שולחנות ואובייקטים בסקיצה"
          >
            <defs>
              <clipPath id={printClipId}>
                {hall.shape === "rectangle" ? (
                  <rect x="0" y="0" width={hallSize.width} height={hallSize.height} />
                ) : (
                  <ellipse
                    cx={hallSize.width / 2}
                    cy={hallSize.height / 2}
                    rx={hallSize.width / 2}
                    ry={hallSize.height / 2}
                  />
                )}
              </clipPath>
            </defs>
            {background && backgroundRect && (
              <image
                href={background.url}
                x={backgroundRect.x}
                y={backgroundRect.y}
                width={backgroundRect.width}
                height={backgroundRect.height}
                opacity={background.opacity}
                preserveAspectRatio="none"
                clipPath={`url(#${printClipId})`}
              />
            )}
            {hall.shape === "rectangle" ? (
              <rect
                x="0"
                y="0"
                width={hallSize.width}
                height={hallSize.height}
                fill={background ? "none" : "white"}
                stroke="#34475a"
                strokeWidth="3"
              />
            ) : (
              <ellipse
                cx={hallSize.width / 2}
                cy={hallSize.height / 2}
                rx={hallSize.width / 2}
                ry={hallSize.height / 2}
                fill={background ? "none" : "white"}
                stroke="#34475a"
                strokeWidth="3"
              />
            )}
            {plan.objects.map((object) => (
              <g
                key={object.id}
                transform={`translate(${object.x} ${object.y}) rotate(${object.rotation} ${object.width / 2} ${object.height / 2})`}
              >
                <rect
                  width={object.width}
                  height={object.height}
                  rx="8"
                  fill={object.kind === "zone" ? "#fff1d6" : "#e0eeed"}
                  stroke="#326e6a"
                  strokeWidth="3"
                />
                <text
                  x={object.width / 2}
                  y={object.height / 2}
                  dominantBaseline="middle"
                  textAnchor="middle"
                  direction="rtl"
                  fontSize={Math.max(16, minFontSize)}
                  fill="#173c39"
                  fontFamily="Arial, sans-serif"
                >
                  {shortLabel(object.label)}
                </text>
              </g>
            ))}
            {plan.tables.map((table) => {
              const dimensions = tableDimensions(table);
              const occupancy =
                OCCUPANCY_PRESENTATION[seatingOccupancyState(occupied(table.id), table.capacity)];
              const zoneLabel =
                table.zone && table.zone.length > 16 ? `${table.zone.slice(0, 15)}…` : table.zone;
              return (
                <g
                  key={table.id}
                  transform={`translate(${table.x} ${table.y}) rotate(${table.rotation})`}
                >
                  {table.shape === "round" ? (
                    <circle
                      r={dimensions.width / 2}
                      fill={occupancy.fill}
                      stroke={occupancy.stroke}
                      strokeWidth="3"
                    />
                  ) : (
                    <rect
                      x={-dimensions.width / 2}
                      y={-dimensions.height / 2}
                      width={dimensions.width}
                      height={dimensions.height}
                      rx="12"
                      fill={occupancy.fill}
                      stroke={occupancy.stroke}
                      strokeWidth="3"
                    />
                  )}
                  <g transform={`rotate(${-table.rotation})`}>
                    <text
                      y={compactMap ? 0 : -4}
                      dominantBaseline={compactMap ? "central" : undefined}
                      textAnchor="middle"
                      direction="rtl"
                      fontSize={compactMap ? 10 / pointsPerUnit : Math.max(17, minFontSize)}
                      fontWeight="bold"
                      fill="#2e2b25"
                      fontFamily="Arial, sans-serif"
                    >
                      {compactMap ? table.number : `שולחן ${table.number}`}
                    </text>
                    {!compactMap && (
                      <text
                        y="20"
                        textAnchor="middle"
                        fontSize={Math.max(16, minFontSize)}
                        direction="ltr"
                        fill="#2e2b25"
                        fontFamily="Arial, sans-serif"
                      >
                        {occupied(table.id)}/{table.capacity}
                      </text>
                    )}
                    {!compactMap && zoneLabel && (
                      <text
                        y={tableHalfExtents(table).y + 17}
                        textAnchor="middle"
                        direction="rtl"
                        fontSize={Math.max(12, minFontSize)}
                        fill="#34475a"
                        fontFamily="Arial, sans-serif"
                      >
                        {zoneLabel}
                      </text>
                    )}
                  </g>
                </g>
              );
            })}
          </svg>
          <p className="seating-print-note">
            {compactMap
              ? content === "map"
                ? "המספרים בסקיצה תואמים למספרי השולחנות במקרא."
                : "המספרים בסקיצה תואמים למספרי השולחנות ברשימת השיבוצים."
              : "הצורה מסמנת את סוג השולחן."}{" "}
            <bdi dir="ltr">8/10</bdi> מציין 8 משובצים מתוך 10 מקומות.
          </p>
          <div className="seating-print-occupancy-legend" aria-label="מקרא צבעי תפוסת שולחנות">
            {OCCUPANCY_STATES.map((state) => {
              const presentation = OCCUPANCY_PRESENTATION[state];
              return (
                <span key={state}>
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                    <circle
                      cx="6"
                      cy="6"
                      r="5"
                      fill={presentation.fill}
                      stroke={presentation.stroke}
                    />
                  </svg>
                  {presentation.label}
                </span>
              );
            })}
          </div>
          {content === "map" && legendTables.length > 0 && (
            <div className="seating-print-table-legend">
              <h2>
                {compactMap
                  ? "מקרא שולחנות ותפוסה"
                  : hasSeatRanges
                    ? "מקרא שולחנות ומושבים"
                    : "מקרא שמות שולחנות"}
              </h2>
              <ol>
                {legendTables.map((table) => (
                  <li key={table.id}>
                    {seatingTableLabel(table)}
                    {compactMap && (
                      <>
                        {" "}
                        ·{" "}
                        <bdi dir="ltr">
                          {occupied(table.id)}/{table.capacity}
                        </bdi>
                        {table.zone && <> · {table.zone}</>}
                      </>
                    )}
                    {seatRanges(table)}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
      )}
      {content !== "map" && (
        <div className="seating-print-list-page">
          {heading("רשימת שולחנות ושיבוצים")}
          {!plan.tables.length && <p>אין שולחנות בסקיצה זו.</p>}
          <div className="seating-print-grid">
            {plan.tables.flatMap((table) => {
              const rows = byTable.get(table.id) ?? [];
              // A4 landscape is the shortest page. Leave room for the header
              // and two lines per guest so even a long table has labelled sections.
              const rowsPerCard = 12;
              const sections = Math.max(1, Math.ceil(rows.length / rowsPerCard));
              const count = occupied(table.id);
              return Array.from({ length: sections }, (_, section) => {
                const start = section * rowsPerCard;
                return (
                  <article key={table.id + "-" + section} className="seating-print-table">
                    <h3>
                      {seatingTableLabel(table)} ·{" "}
                      <bdi dir="ltr">
                        {count}/{table.capacity}
                      </bdi>
                    </h3>
                    {(table.zone || sections > 1) && (
                      <p>
                        {table.zone && <>אזור {table.zone}</>}
                        {table.zone && sections > 1 && " · "}
                        {sections > 1 && (
                          <>
                            חלק {section + 1} מתוך {sections}
                          </>
                        )}
                      </p>
                    )}
                    {seatRanges(table)}
                    {rows.length ? (
                      <ul>
                        {rows.slice(start, start + rowsPerCard).map((assignment) => {
                          const label = assignment.memberId
                            ? memberNames[assignment.memberId] ||
                              guestNames[assignment.guestId] ||
                              "שם חסר"
                            : guestNames[assignment.guestId] || "שם חסר";
                          return (
                            <li key={assignment.id}>
                              <span className="seating-print-place">
                                {assignment.seatNumber
                                  ? `מושב ${assignment.seatNumber}`
                                  : assignment.count === 1
                                    ? "מקום אחד"
                                    : `${assignment.count} מקומות`}
                              </span>
                              <bdi>{label}</bdi>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p>אין שיבוצים לשולחן זה</p>
                    )}
                  </article>
                );
              });
            })}
          </div>
          {plan.objects.length > 0 && (
            <p className="seating-print-objects">
              אזורי האולם: {plan.objects.map((object) => object.label).join(" · ")}
            </p>
          )}
          <p className="seating-print-note">
            הרשימה כוללת משובצים בלבד. פרטי קשר, מתנות והערות אישיות אינם נכללים.
          </p>
        </div>
      )}
    </section>
  );
}
