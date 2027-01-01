import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Bus, Plus, Trash2 } from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { WorkspaceLoadError } from "@/components/WorkspaceLoadError";
import { useGuests } from "@/hooks/useGuests";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { newSecureUuid } from "@/lib/secure-uuid";
import {
  addPickupRoutesToPlan,
  assessTransport,
  assignTransportGroup,
  availableTransportGuestsForRoute,
  decodeTransportPlan,
  routeOccupancy,
  routesForPickupLocations,
  sameTransportPlan,
  setRouteVehicle,
  type TransportGuest,
  type TransportPlan,
} from "@/lib/transport-domain";

const EMPTY_PLAN: TransportPlan = { vehicles: [], routes: [], assignments: [] };

export default function TransportPlanner() {
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const canView = !!workspace.activeWorkspace && workspace.can("guests_view");
  const canEdit = canView && workspace.can("guests_edit") && subscription.canEdit;
  if (workspace.loading) return <State title="טוענים סביבת עבודה" />;
  if (workspace.error) return <WorkspaceLoadError />;
  if (!workspace.activeWorkspace || !eventId) return <State title="אין סביבת עבודה פעילה" />;
  if (!canView) return <State title="אין לך הרשאה לצפייה בנתוני ההסעות של המוזמנים" />;
  return (
    <div dir="rtl" className="min-h-screen bg-background text-foreground">
      <AppTopBar subscription={subscription} />
      <Planner
        key={eventId}
        eventId={eventId}
        eventName={workspace.activeWorkspace.event_name}
        canEdit={canEdit}
        loadingPermission={subscription.loading}
        permissionError={!!subscription.error}
        refreshAccess={() => {
          void Promise.allSettled([workspace.refresh(), subscription.refresh()]);
        }}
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

function Planner({
  eventId,
  eventName,
  canEdit: permissionCanEdit,
  loadingPermission,
  permissionError,
  refreshAccess,
}: {
  eventId: string;
  eventName: string;
  canEdit: boolean;
  loadingPermission: boolean;
  permissionError: boolean;
  refreshAccess: () => void;
}) {
  const guests = useGuests(eventId, true);
  const [plan, setPlan] = useState<TransportPlan>(EMPTY_PLAN);
  const planRef = useRef<TransportPlan>(EMPTY_PLAN);
  const savedPlanRef = useRef<TransportPlan>(EMPTY_PLAN);
  const savedVersionRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const loadedRef = useRef(false);
  const mountedRef = useRef(true);
  const loadPendingRef = useRef(false);
  const savePendingRef = useRef(false);
  const unverifiedSave = useRef(false);
  const [loaded, setLoaded] = useState(false);
  const [loadingPlan, setLoadingPlan] = useState(true);
  const [refreshingPlan, setRefreshingPlan] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [writeDenied, setWriteDenied] = useState(false);
  // Hold the server refusal until the permission cache sees the revocation.
  // A later grant can then re-enable edits without a new login.
  useEffect(() => {
    if (!permissionCanEdit) setWriteDenied(false);
  }, [permissionCanEdit]);
  const [dirty, setDirty] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planConflict, setPlanConflict] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [vehicleName, setVehicleName] = useState("");
  const [vehicleCapacity, setVehicleCapacity] = useState(20);
  const [selectedByRoute, setSelectedByRoute] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [sourceRefreshFailed, setSourceRefreshFailed] = useState(false);
  const sourceRefreshPendingRef = useRef(false);
  const loadPlan = useCallback(
    async (mode: "refresh" | "replace" | "verify" = "refresh") => {
      if (loadPendingRef.current || (savePendingRef.current && mode !== "verify")) return false;
      if (!mountedRef.current) return false;
      const atStart = planRef.current;
      loadPendingRef.current = true;
      setLoadingPlan(!loadedRef.current);
      setRefreshingPlan(loadedRef.current);
      try {
        const { data, error: readError } = await withRequestDeadline((signal) =>
          supabase
            .rpc("get_workspace_transport_plan", { _event_id: eventId })
            .abortSignal(signal)
            .maybeSingle(),
        );
        if (readError) throw readError;
        const decoded = data ? decodeTransportPlan(data.plan) : EMPTY_PLAN;
        if (!decoded || (data && (!Number.isSafeInteger(data.version) || data.version < 1))) {
          throw new Error("Invalid saved transport plan");
        }
        if (!mountedRef.current) return false;
        // Discard consent covers only the draft present when refresh started.
        const replace = mode === "replace" && planRef.current === atStart;
        const changed = (data?.version ?? null) !== savedVersionRef.current;
        const confirmed =
          unverifiedSave.current &&
          changed &&
          !!data &&
          sameTransportPlan(planRef.current, decoded);
        if (dirtyRef.current && !replace && !confirmed) {
          if (changed) {
            setPlanConflict(true);
            setError(null);
          } else if (unverifiedSave.current) {
            setError(
              "השמירה לא אומתה. הגרסה בשרת לא השתנתה. הטיוטה נשארה במסך ואפשר לנסות לשמור שוב.",
            );
          }
        } else {
          planRef.current = decoded;
          savedPlanRef.current = decoded;
          savedVersionRef.current = data?.version ?? null;
          dirtyRef.current = false;
          setPlan(decoded);
          setDirty(false);
          setPlanConflict(false);
          setSavedAt(data?.updated_at ?? null);
          setError(null);
        }
        unverifiedSave.current = false;
        loadedRef.current = true;
        setLoaded(true);
        setPlanError(null);
        return true;
      } catch (reason) {
        if (mountedRef.current) {
          if (reason && typeof reason === "object" && "code" in reason && reason.code === "42501") {
            planRef.current = EMPTY_PLAN;
            savedPlanRef.current = EMPTY_PLAN;
            savedVersionRef.current = null;
            unverifiedSave.current = false;
            dirtyRef.current = false;
            loadedRef.current = false;
            setPlan(EMPTY_PLAN);
            setDirty(false);
            setLoaded(false);
            setPlanError("ההרשאה לצפות בתוכנית ההסעות אינה זמינה כעת.");
          } else if (unverifiedSave.current) {
            setPlanError(
              "השמירה לא אומתה. לחצו על ״רענון תוכנית״ כדי לבדוק מה נשמר בלי לשלוח שוב.",
            );
          } else {
            setPlanError("לא הצלחנו לטעון את תוכנית ההסעות. בדקו חיבור והרשאות ונסו שוב.");
          }
        }
        return false;
      } finally {
        loadPendingRef.current = false;
        if (mountedRef.current) {
          setLoadingPlan(false);
          setRefreshingPlan(false);
        }
      }
    },
    [eventId],
  );
  useEffect(() => {
    mountedRef.current = true;
    void loadPlan();
    return () => {
      mountedRef.current = false;
    };
  }, [loadPlan]);
  useEffect(() => {
    const refreshIfVisible = () => {
      if (!document.hidden) void loadPlan();
    };
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    const interval = window.setInterval(refreshIfVisible, 60_000);
    return () => {
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.clearInterval(interval);
    };
  }, [loadPlan]);
  const reloadGuests = guests.reload;
  const refreshGuests = useCallback(async () => {
    if (guests.loading || sourceRefreshPendingRef.current) return;
    sourceRefreshPendingRef.current = true;
    setSourceRefreshFailed(false);
    try {
      setSourceRefreshFailed(!(await reloadGuests()));
    } catch {
      setSourceRefreshFailed(true);
    } finally {
      sourceRefreshPendingRef.current = false;
    }
  }, [guests.loading, reloadGuests]);
  useEffect(() => {
    const refreshIfVisible = () => {
      if (!document.hidden) void refreshGuests();
    };
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    const interval = window.setInterval(refreshIfVisible, 60_000);
    return () => {
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.clearInterval(interval);
    };
  }, [refreshGuests]);
  const guestSourceReady =
    !guests.loading && !guests.refreshing && !guests.error && !sourceRefreshFailed;
  const transportGuests = useMemo<TransportGuest[]>(
    () =>
      guests.allGuests
        .filter((guest) => guest.needs_transport)
        .map((guest) => ({
          id: guest.id,
          name: guest.full_name,
          groupSize: guest.group_size,
          pickupLocation: guest.pickup_location,
        })),
    [guests.allGuests],
  );
  useEffect(() => {
    if (!guestSourceReady) return;
    setSelectedByRoute((current) => {
      let changed = false;
      const next = { ...current };
      for (const [routeId, guestId] of Object.entries(current)) {
        const route = plan.routes.find((item) => item.id === routeId);
        if (
          !route ||
          !availableTransportGuestsForRoute(route, plan, transportGuests).some(
            (guest) => guest.id === guestId,
          )
        ) {
          delete next[routeId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [guestSourceReady, plan, transportGuests]);
  const summary = assessTransport(plan, transportGuests);
  const canEdit =
    permissionCanEdit && !writeDenied && loaded && !planError && !planConflict && !savingPlan;
  const transportPeople = transportGuests.reduce((sum, guest) => sum + guest.groupSize, 0);
  const assignedPeople =
    transportPeople - summary.unassigned.reduce((sum, guest) => sum + guest.groupSize, 0);

  // Apply transitions synchronously so rapid actions see the latest draft and validation throws
  // in the event handler, not later inside React's state updater.
  function updatePlan(transition: (current: TransportPlan) => TransportPlan) {
    const next = transition(planRef.current);
    planRef.current = next;
    setPlan(next);
    const changed = JSON.stringify(next) !== JSON.stringify(savedPlanRef.current);
    dirtyRef.current = changed;
    setDirty(changed);
  }

  async function savePlan() {
    if (
      !canEdit ||
      !dirtyRef.current ||
      !guestSourceReady ||
      savePendingRef.current ||
      loadPendingRef.current
    )
      return;
    if (
      summary.staleAssignments.length ||
      summary.changedPickup.length ||
      summary.overCapacity.length ||
      summary.routesWithoutVehicle.length
    ) {
      setError("תקנו שיבוצים לא מעודכנים או חריגות קיבולת לפני שמירת התוכנית.");
      return;
    }
    savePendingRef.current = true;
    setSavingPlan(true);
    setError(null);
    const snapshot = planRef.current;
    try {
      const { data, error: saveError } = await withRequestDeadline((signal) =>
        supabase
          .rpc("save_workspace_transport_plan", {
            _event_id: eventId,
            // Generated RPC types do not represent the nullable first-save version.
            _expected_version: savedVersionRef.current as number,
            _plan: {
              vehicles: snapshot.vehicles.map((item) => ({ ...item })),
              routes: snapshot.routes.map((item) => ({ ...item })),
              assignments: snapshot.assignments.map((item) => ({ ...item })),
            },
          })
          .abortSignal(signal)
          .single(),
      );
      if (!mountedRef.current) return;
      if (saveError?.code === "PT409") {
        setPlanConflict(true);
        return;
      }
      if (saveError?.code === "42501") {
        setWriteDenied(true);
        refreshAccess();
        setError("השמירה נדחתה. אין כרגע הרשאה לעדכן את תוכנית ההסעות.");
        await loadPlan("verify");
        return;
      }
      if (saveError?.code === "22023") {
        setError(
          "התוכנית לא נשמרה. בדקו את הקיבולת, השיבוצים ונקודות האיסוף לפי רשימת המוזמנים העדכנית.",
        );
        await refreshGuests();
        return;
      }
      if (saveError || !data || data.version !== (savedVersionRef.current ?? 0) + 1)
        throw new Error("Unverified transport save");
      savedPlanRef.current = snapshot;
      savedVersionRef.current = data.version;
      dirtyRef.current = false;
      setDirty(false);
      setSavedAt(data.updated_at);
      setPlanConflict(false);
    } catch {
      if (mountedRef.current) {
        unverifiedSave.current = true;
        await loadPlan("verify");
      }
    } finally {
      savePendingRef.current = false;
      if (mountedRef.current) setSavingPlan(false);
    }
  }

  async function refreshPlan() {
    if (planError && !planConflict) {
      await loadPlan();
      return;
    }
    if (
      dirtyRef.current &&
      !window.confirm("טעינה מחדש תחליף את שינויי ההסעות שטרם נשמרו. להמשיך?")
    )
      return;
    await loadPlan("replace");
  }

  function addVehicle() {
    if (!canEdit) return;
    const capacity = Number(vehicleCapacity);
    if (!vehicleName.trim() || !Number.isSafeInteger(capacity) || capacity < 1) {
      setError("יש להזין שם רכב וקיבולת חיובית ושלמה");
      return;
    }
    updatePlan((current) => ({
      ...current,
      vehicles: [...current.vehicles, { id: newSecureUuid(), label: vehicleName.trim(), capacity }],
    }));
    setVehicleName("");
    setVehicleCapacity(20);
    setError(null);
  }

  function addPickupRoutes() {
    if (!canEdit || !guestSourceReady || sourceRefreshPendingRef.current) return;
    const additions = routesForPickupLocations(transportGuests, planRef.current.routes);
    if (!additions.length) {
      setError("כבר קיימים מסלולים לכל נקודות האיסוף שהוגדרו.");
      return;
    }
    updatePlan((current) => addPickupRoutesToPlan(current, transportGuests));
    setError(null);
  }

  function changeVehicle(routeId: string, vehicleId: string) {
    if (!canEdit) return;
    try {
      updatePlan((current) => setRouteVehicle(current, routeId, vehicleId || null));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "שיוך הרכב נכשל");
    }
  }

  function addGroup(routeId: string) {
    if (!canEdit || !guestSourceReady || sourceRefreshPendingRef.current) return;
    try {
      updatePlan((current) =>
        assignTransportGroup(current, transportGuests, selectedByRoute[routeId], routeId),
      );
      setSelectedByRoute((current) => ({ ...current, [routeId]: "" }));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "שיבוץ ההסעה נכשל");
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 md:px-6">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">{eventName}</p>
          <h1 className="font-display text-3xl">ניהול הסעות</h1>
        </div>
        <Link to="/guests" className="rounded-full border border-border px-4 py-2 text-sm">
          עריכת פרטי הסעה במוזמנים
        </Link>
      </div>
      <div role="status" className="mb-5 rounded-2xl border border-gold/40 bg-gold/10 p-4 text-sm">
        תוכנית ההסעות נשמרת לסביבת העבודה רק לאחר לחיצה על ״שמור תוכנית״. אין כאן ניווט, תזמון
        נסיעות או הזמנת רכב אמיתית.
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3 text-sm">
        <span>
          {loadingPlan
            ? "טוענים תוכנית..."
            : planConflict
              ? "קיימת גרסה חדשה בשרת"
              : dirty
                ? "יש שינויים שלא נשמרו"
                : savedAt
                  ? "התוכנית שמורה"
                  : "עדיין אין תוכנית שמורה"}
        </span>
        <button
          type="button"
          onClick={() => void savePlan()}
          disabled={!canEdit || !dirty || !guestSourceReady || refreshingPlan}
          className="min-h-10 rounded-lg bg-gold/20 px-3 font-medium ring-1 ring-gold/40 disabled:opacity-40"
        >
          {savingPlan ? "שומרים..." : "שמור תוכנית"}
        </button>
        <button
          type="button"
          onClick={() => void refreshPlan()}
          disabled={loadingPlan || refreshingPlan || savingPlan}
          className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
        >
          {refreshingPlan ? "מרעננים..." : "רענון תוכנית"}
        </button>
      </div>
      {planError && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          {planError}
        </p>
      )}
      {planConflict && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          התוכנית השתנתה בשרת. הטיוטה המקומית נשמרה במסך. השתמשו ב״רענון תוכנית״ כדי לטעון את הגרסה
          העדכנית.
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-3 text-sm">
        <span>קבוצות המוזמנים עשויות להשתנות בזמן שהטיוטה פתוחה. רעננו לפני שיבוץ נוסף.</span>
        <button
          type="button"
          onClick={() => void refreshGuests()}
          disabled={guests.loading || guests.refreshing}
          className="min-h-10 rounded-lg border border-border px-3 font-medium disabled:opacity-50"
        >
          {guests.refreshing ? "מרעננים..." : "רענון נתוני מוזמנים"}
        </button>
      </div>
      {guests.refreshing && !guests.loading && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          מרעננים קבוצות מוזמנים. יצירת מסלולים ושיבוץ קבוצות ממתינים לנתונים מעודכנים.
        </p>
      )}
      {(!permissionCanEdit || writeDenied) && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          {loadingPermission
            ? "בודקים הרשאות עריכה..."
            : permissionError
              ? "לא הצלחנו לבדוק את מצב המנוי; העריכה חסומה."
              : "מצב צפייה בלבד. תוכנית ההסעות זמינה לקריאה לפי הרשאות המוזמנים."}
        </p>
      )}
      {loadingPlan ? (
        <p className="rounded-xl bg-card p-4 text-sm">טוענים את תוכנית ההסעות...</p>
      ) : !loaded ? (
        <button
          type="button"
          onClick={() => void loadPlan()}
          className="rounded-xl border border-border bg-card p-4 text-sm underline"
        >
          נסו לטעון את התוכנית שוב
        </button>
      ) : guests.loading ? (
        <p className="rounded-xl bg-card p-4 text-sm">טוענים קבוצות מוזמנים...</p>
      ) : guests.error || sourceRefreshFailed ? (
        <div role="alert" className="rounded-xl bg-destructive/10 p-4 text-sm text-destructive">
          <p>רשימת המוזמנים אינה מעודכנת. הטיוטה נשמרה, והשיבוץ חסום עד לרענון מוצלח.</p>
          <button type="button" onClick={() => void refreshGuests()} className="underline">
            נסו שוב
          </button>
        </div>
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["קבוצות להסעה", transportGuests.length],
              ["אנשים להסעה", transportPeople],
              ["שובצו", assignedPeople],
              ["טרם שובצו", transportPeople - assignedPeople],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-xl font-bold tabular-nums">{value}</p>
              </div>
            ))}
          </div>
          {error && (
            <p
              role="alert"
              className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
            >
              {error}
            </p>
          )}
          {summary.missingPickup.length > 0 && (
            <div
              role="alert"
              className="mb-5 rounded-xl border border-gold/40 bg-gold/10 p-4 text-sm"
            >
              <p>{summary.missingPickup.length} קבוצות צריכות הסעה אבל חסרה להן נקודת איסוף:</p>
              <p className="mt-1">{summary.missingPickup.map((guest) => guest.name).join(" · ")}</p>
              <Link to="/guests" className="mt-2 inline-block font-semibold underline">
                עדכנו נקודות איסוף ברשימת המוזמנים
              </Link>
            </div>
          )}
          {(summary.staleAssignments.length > 0 || summary.changedPickup.length > 0) && (
            <p
              role="alert"
              className="mb-5 rounded-xl bg-destructive/10 p-4 text-sm text-destructive"
            >
              נתוני המוזמנים השתנו מאז השיבוץ: {summary.staleAssignments.length} שיבוצים לקבוצות
              שאינן ברשימה ו־{summary.changedPickup.length} שיבוצים עם נקודת איסוף שונה. השיבוצים לא
              נמחקו; בדקו והסירו אותם במידת הצורך.
            </p>
          )}
          <section className="mb-5 rounded-2xl border border-border bg-card p-4">
            <h2 className="mb-3 font-semibold">
              <Bus size={18} className="ml-1 inline" /> רכבים בטיוטה
            </h2>
            <div className="mb-3 grid gap-2 sm:grid-cols-[1fr_8rem_auto]">
              <label className="text-sm">
                שם הרכב
                <input
                  value={vehicleName}
                  disabled={!canEdit}
                  onChange={(event) => setVehicleName(event.target.value)}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-40"
                />
              </label>
              <label className="text-sm">
                מקומות
                <input
                  type="number"
                  min="1"
                  value={vehicleCapacity}
                  disabled={!canEdit}
                  onChange={(event) => setVehicleCapacity(Number(event.target.value))}
                  className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-40"
                />
              </label>
              <button
                type="button"
                disabled={!canEdit}
                onClick={addVehicle}
                className="mt-auto inline-flex items-center justify-center gap-1 rounded-lg bg-gold/20 px-3 py-2 text-sm ring-1 ring-gold/40 disabled:opacity-40"
              >
                <Plus size={15} /> הוסף רכב
              </button>
            </div>
            {!plan.vehicles.length ? (
              <p className="text-sm text-muted-foreground">עדיין אין רכבים בטיוטה.</p>
            ) : (
              <ul className="space-y-2">
                {plan.vehicles.map((vehicle) => (
                  <li
                    key={vehicle.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-secondary/50 p-2 text-sm"
                  >
                    <span>{vehicle.label}</span>
                    <div className="flex items-center gap-2">
                      <label>
                        קיבולת{" "}
                        <input
                          type="number"
                          min="1"
                          value={vehicle.capacity}
                          disabled={!canEdit}
                          onChange={(event) => {
                            const capacity = Number(event.target.value);
                            if (!Number.isSafeInteger(capacity) || capacity < 1) {
                              setError("קיבולת חייבת להיות חיובית ושלמה");
                              return;
                            }
                            updatePlan((current) => ({
                              ...current,
                              vehicles: current.vehicles.map((item) =>
                                item.id === vehicle.id ? { ...item, capacity } : item,
                              ),
                            }));
                            setError(null);
                          }}
                          className="w-16 rounded border border-border bg-background px-2 py-1 disabled:opacity-40"
                        />
                      </label>
                      <button
                        type="button"
                        aria-label={`מחק רכב ${vehicle.label}`}
                        disabled={
                          !canEdit || plan.routes.some((route) => route.vehicleId === vehicle.id)
                        }
                        onClick={() =>
                          updatePlan((current) => ({
                            ...current,
                            vehicles: current.vehicles.filter((item) => item.id !== vehicle.id),
                          }))
                        }
                        className="rounded border border-destructive/40 p-1 text-destructive disabled:opacity-40"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">מסלולים לפי נקודת איסוף</h2>
              <button
                type="button"
                disabled={!canEdit || !guestSourceReady || !transportGuests.length}
                onClick={addPickupRoutes}
                className="rounded-full border border-border px-3 py-2 text-sm disabled:opacity-40"
              >
                צור מסלולים מנקודות איסוף
              </button>
            </div>
            {!plan.routes.length ? (
              <p className="rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                עדיין אין מסלולים בטיוטה. הוסיפו רכב וצרו מסלולים מנקודות האיסוף.
              </p>
            ) : (
              plan.routes.map((route) => {
                const vehicle = plan.vehicles.find((item) => item.id === route.vehicleId);
                const occupied = routeOccupancy(plan, transportGuests, route.id);
                const routeAssignments = plan.assignments.filter(
                  (item) => item.routeId === route.id,
                );
                const options = availableTransportGuestsForRoute(route, plan, transportGuests);
                const selectedGuestId = options.some(
                  (guest) => guest.id === selectedByRoute[route.id],
                )
                  ? selectedByRoute[route.id]
                  : "";
                const overflow = summary.overCapacity.find((item) => item.routeId === route.id);
                return (
                  <article key={route.id} className="rounded-2xl border border-border bg-card p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h3 className="font-semibold">{route.label}</h3>
                        <p className="text-xs text-muted-foreground">
                          נקודת איסוף: {route.pickupLocation}
                        </p>
                      </div>
                      <button
                        type="button"
                        aria-label={`מחק מסלול ${route.label}`}
                        disabled={!canEdit || routeAssignments.length > 0}
                        onClick={() =>
                          updatePlan((current) => ({
                            ...current,
                            routes: current.routes.filter((item) => item.id !== route.id),
                          }))
                        }
                        className="rounded border border-destructive/40 p-1 text-destructive disabled:opacity-40"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <div className="mt-3 flex flex-wrap items-end gap-3">
                      <label className="min-w-[180px] flex-1 text-sm">
                        רכב
                        <select
                          value={route.vehicleId ?? ""}
                          disabled={!canEdit}
                          onChange={(event) => changeVehicle(route.id, event.target.value)}
                          className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 disabled:opacity-40"
                        >
                          <option value="">בחרו רכב</option>
                          {plan.vehicles.map((item) => (
                            <option
                              key={item.id}
                              value={item.id}
                              disabled={plan.routes.some(
                                (other) => other.id !== route.id && other.vehicleId === item.id,
                              )}
                            >
                              {item.label} · {item.capacity} מקומות
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="text-sm">
                        {occupied} מתוך {vehicle?.capacity ?? "—"} מקומות
                      </p>
                    </div>
                    {overflow && (
                      <p role="alert" className="mt-2 text-sm text-destructive">
                        חריגה של {overflow.excess} מקומות אחרי שינוי קיבולת או כמות מוזמנים.
                        השיבוצים נשמרו לטיפול.
                      </p>
                    )}
                    {!route.vehicleId && routeAssignments.length > 0 && (
                      <p role="alert" className="mt-2 text-sm text-destructive">
                        למסלול יש שיבוצים אך אין רכב משויך.
                      </p>
                    )}
                    {canEdit && (
                      <div className="mt-3 flex flex-wrap items-end gap-2 border-t border-border pt-3">
                        <label className="min-w-[170px] flex-1 text-sm">
                          קבוצת הזמנה
                          <select
                            value={selectedGuestId}
                            onChange={(event) =>
                              setSelectedByRoute((current) => ({
                                ...current,
                                [route.id]: event.target.value,
                              }))
                            }
                            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
                          >
                            <option value="">בחרו קבוצה</option>
                            {options.map((guest) => (
                              <option key={guest.id} value={guest.id}>
                                {guest.name} · {guest.groupSize} אנשים
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          disabled={!guestSourceReady || !selectedGuestId || !route.vehicleId}
                          onClick={() => addGroup(route.id)}
                          className="rounded-lg bg-gold/20 px-3 py-2 text-sm ring-1 ring-gold/40 disabled:opacity-40"
                        >
                          שבצו להסעה
                        </button>
                      </div>
                    )}
                    {!routeAssignments.length ? (
                      <p className="mt-3 text-sm text-muted-foreground">
                        אין קבוצות משובצות למסלול.
                      </p>
                    ) : (
                      <ul className="mt-3 space-y-2">
                        {routeAssignments.map((assignment) => {
                          const guest = transportGuests.find(
                            (item) => item.id === assignment.guestId,
                          );
                          return (
                            <li
                              key={assignment.guestId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-secondary/50 p-2 text-sm"
                            >
                              <span>
                                {guest?.name ?? "קבוצה שכבר אינה ברשימה"} ·{" "}
                                {guest?.groupSize ?? "—"} אנשים
                              </span>
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    updatePlan((current) => ({
                                      ...current,
                                      assignments: current.assignments.filter(
                                        (item) => item.guestId !== assignment.guestId,
                                      ),
                                    }))
                                  }
                                  className="rounded border border-border px-2 py-1"
                                >
                                  הסר שיבוץ
                                </button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </article>
                );
              })
            )}
          </section>
          <p className="mt-5 text-xs text-muted-foreground">
            הטיוטה אינה כוללת זמני נסיעה, פיצול קבוצות, מסלולי מפה או הזמנת ספק. בדקו פרטים אלה
            ידנית לפני תפעול יום האירוע.
          </p>
        </>
      )}
    </main>
  );
}
