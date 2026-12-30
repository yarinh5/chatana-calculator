import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { isUnansweredNotice } from "@/lib/notifications";
import {
  Check,
  Copy,
  ExternalLink,
  Link as LinkIcon,
  Loader2,
  MessageCircle,
  Pencil,
  RefreshCw,
  Search,
  Send,
  Settings,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AppTopBar } from "@/components/AppTopBar";
import { WeddingDetailControl } from "@/components/wedding/WeddingDetailControl";
import { CampaignHistory } from "@/components/rsvp/CampaignHistory";
import { RsvpReplyConflict } from "@/components/rsvp/RsvpReplyConflict";
import { campaignReviewQA } from "@/lib/campaign-review-qa";
import { RsvpCampaignDraft } from "@/components/rsvp/RsvpCampaignDraft";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { UpgradeDialog } from "@/components/subscription/UpgradeDialog";
import { useRsvp } from "@/hooks/useRsvp";
import { useAuth } from "@/hooks/use-auth";
import { contactSearch } from "@/lib/contact-import";
import { matchesCurrentRsvpLink, nextCampaignLinkExpiryDelay } from "@/lib/rsvp-campaign";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import {
  RSVP_STATUS_LABELS,
  RSVP_STATUS_VARIANTS,
  RSVP_STATUSES,
  buildWhatsappMessage,
  formatRsvpDate,
  formatRsvpResponseRate,
  isUnansweredRsvp,
  normalizePhoneForWhatsapp,
  validateConfirmedCount,
  type RsvpRow,
  type RsvpStats,
  type RsvpStatus,
} from "@/lib/rsvp";
import type { UpgradeReason } from "@/lib/subscription";

type StatusFilter = RsvpStatus | "all" | "unanswered";
const PAGE_SIZE = 50;
const byName = new Intl.Collator("he-IL", { numeric: true });

type EditDraft = {
  status: RsvpStatus;
  confirmedCount: number | null;
  note: string;
  dietaryNotes: string;
};

export default function Rsvp() {
  const { user } = useAuth();
  const { activeEventId } = useWorkspace();
  return <WorkspaceRsvp key={`${user?.id}:${activeEventId}`} />;
}

function WorkspaceRsvp() {
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const canView = !!workspace.activeWorkspace && workspace.can("rsvp_view");
  const rsvp = useRsvp(canView ? eventId : null);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const listStart = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const fromNotice = isUnansweredNotice(location.state, eventId);
  const [filter, setFilter] = useState<StatusFilter>(fromNotice ? "unanswered" : "all");
  const statusFilter = useRef<HTMLSelectElement>(null);
  const handledNotice = useRef<string | null>(null);
  const [editing, setEditing] = useState<RsvpRow | null>(null);
  const [linkGuestId, setLinkGuestId] = useState<string | null>(null);
  const linkGuest =
    linkGuestId && canView ? rsvp.rows.find((row) => row.guest_id === linkGuestId) : null;
  const [showCampaignDraft, setShowCampaignDraft] = useState(false);
  const campaignLeaveGuard = useRef<(() => boolean) | null>(null);
  const [linkMutationVersion, setLinkMutationVersion] = useState(0);
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const canEdit = canView && workspace.can("rsvp_edit") && subscription.canEdit;
  const readOnly = !canEdit;
  // Keep the editor instance only while the role and last known plan still permit it.
  const retryCampaignSubscription =
    canView &&
    workspace.can("rsvp_edit") &&
    subscription.error &&
    (subscription.isTrialActive || subscription.isPremiumActive)
      ? subscription.refresh
      : undefined;
  const expiredReason: UpgradeReason =
    subscription.status === "premium_expired" ? "premium_expired" : "trial_expired";

  useEffect(() => {
    setSearch("");
    setPage(0);
    setFilter(fromNotice ? "unanswered" : "all");
  }, [eventId, fromNotice, location.key]);

  const rows = useMemo(() => {
    const term = search.trim();
    const matches = contactSearch(term);
    return rsvp.rows
      .filter(
        (row) =>
          filter === "all" ||
          (filter === "unanswered" ? isUnansweredRsvp(row.status) : row.status === filter),
      )
      .filter(
        (row) =>
          !term ||
          matches(row.guest_name, row.guest_phone ? [row.guest_phone] : []) ||
          row.guest_phone?.includes(term) ||
          row.guest_email?.toLowerCase().includes(term.toLowerCase()),
      )
      .sort((a, b) => byName.compare(a.guest_name, b.guest_name));
  }, [filter, rsvp.rows, search]);

  // Only paginate the list. Stats and the campaign editor use the full verified snapshot.
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const offset = currentPage * PAGE_SIZE;
  const visible = rows.slice(offset, offset + PAGE_SIZE);

  function goToPage(next: number) {
    setPage(next);
    listStart.current?.focus({ preventScroll: true });
    listStart.current?.scrollIntoView({ block: "start" });
  }

  const blockEdit = () => {
    if (subscription.isExpired) {
      setUpgradeReason(expiredReason);
      return;
    }
    toast.error("אין לך הרשאה לעריכת אישורי הגעה");
  };

  const state = (() => {
    if (workspace.loading) return <State title="טוען סביבת עבודה" loading />;
    if (workspace.error)
      return <State title="שגיאה בטעינת סביבת העבודה" action={() => void workspace.refresh()} />;
    if (!workspace.activeWorkspace) return <State title="אין סביבת עבודה להצגה" />;
    if (!canView) return <State title="אין לך הרשאה לצפייה באישורי הגעה באירוע הזה" />;
    if (rsvp.loading || subscription.loading) return <State title="טוען אישורי הגעה" loading />;
    if (rsvp.error)
      return <State title="לא הצלחנו לטעון את אישורי ההגעה" action={() => void rsvp.refresh()} />;
    return null;
  })();

  const ready = !state;
  useEffect(() => {
    if (!ready || !fromNotice || !statusFilter.current || handledNotice.current === location.key)
      return;
    handledNotice.current = location.key;
    statusFilter.current.focus({ preventScroll: true });
    statusFilter.current.scrollIntoView({ block: "center" });
  }, [ready, fromNotice, location.key]);

  return (
    <div className="min-h-screen bg-background" dir="rtl">
      <AppTopBar
        subscription={subscription}
        beforeLeave={() => campaignLeaveGuard.current?.() ?? true}
      />
      <main className="mx-auto max-w-6xl px-3 py-5 sm:px-4 md:px-6">
        {state ?? (
          <div className="space-y-5">
            <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
              <h1 className="font-display text-2xl text-foreground sm:text-3xl">אישורי הגעה</h1>
              <Button variant="outline" onClick={() => void rsvp.refresh()}>
                <RefreshCw size={15} className={rsvp.refreshing ? "animate-spin" : ""} />
                רענון
              </Button>
              <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-2">
                <WeddingDetailControl
                  field="event_name"
                  editable={workspace.can("event_edit") && subscription.canEdit}
                />
                <WeddingDetailControl
                  field="wedding_date"
                  editable={workspace.can("event_edit") && subscription.canEdit}
                />
              </div>
            </header>

            {subscription.isExpired && (
              <Banner
                title="הגישה לעריכה הסתיימה"
                text="המידע נשמר, ניתן לצפות באישורי ההגעה אך לא לבצע שינויים."
              />
            )}
            {!workspace.can("rsvp_edit") && (
              <Banner title="צפייה בלבד" text="לתפקיד הנוכחי אין הרשאת עריכת RSVP." />
            )}

            <Stats stats={rsvp.stats} />

            {canView &&
              eventId &&
              (showCampaignDraft ? (
                <RsvpCampaignDraft
                  leaveGuard={campaignLeaveGuard}
                  key={eventId + (canEdit || retryCampaignSubscription ? "-edit" : "-view")}
                  onRetrySubscription={retryCampaignSubscription}
                  eventId={eventId}
                  initialAudience={filter === "unanswered" ? "awaiting_only" : "all"}
                  rows={rsvp.rows}
                  rowsSourceReady={!rsvp.rowsRefreshError}
                  rowsRefreshing={!rsvp.rowsVerified && !rsvp.rowsRefreshError}
                  onRetryRows={rsvp.refresh}
                  canEdit={canEdit}
                  canViewGuests={workspace.can("guests_view")}
                  weddingDate={workspace.activeWorkspace?.wedding_date ?? null}
                  linkMutationVersion={linkMutationVersion}
                  onIssueLink={rsvp.issueLink}
                  onClose={() => setShowCampaignDraft(false)}
                />
              ) : (
                <>
                  <Button variant="outline" onClick={() => setShowCampaignDraft(true)}>
                    טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד
                  </Button>
                  {campaignReviewQA && <CampaignHistory eventId={eventId} canEdit={canEdit} />}
                </>
              ))}

            <section className="rounded-2xl bg-card p-4 ring-1 ring-border">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 font-semibold text-foreground">
                  <Settings size={18} />
                  הגדרות RSVP
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={rsvp.settings.rsvp_collect_dietary}
                    onClick={(event) => {
                      if (readOnly) {
                        event.preventDefault();
                        blockEdit();
                      }
                    }}
                    onChange={(event) =>
                      readOnly ? blockEdit() : void rsvp.updateSettings(event.target.checked)
                    }
                    className="size-4"
                  />
                  אפשר לאורחים לציין הערות תזונתיות
                </label>
              </div>
            </section>

            <section className="rounded-2xl bg-card p-4 ring-1 ring-border">
              <div className="flex flex-col gap-3 md:flex-row md:items-center">
                <div className="relative flex-1">
                  <Search className="absolute right-3 top-3 size-4 text-muted-foreground" />
                  <input
                    value={search}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setPage(0);
                    }}
                    aria-label="חיפוש לפי שם, טלפון או אימייל"
                    placeholder="חיפוש לפי שם, טלפון או אימייל"
                    className="min-h-11 w-full rounded-xl border border-input bg-background pr-9 text-sm"
                  />
                </div>
                <select
                  ref={statusFilter}
                  aria-label="סינון לפי סטטוס"
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.target.value as StatusFilter);
                    setPage(0);
                  }}
                  className="min-h-11 rounded-xl border border-input bg-background px-3 text-sm"
                >
                  <option value="all">כל הסטטוסים</option>
                  <option value="unanswered">טרם השיבו</option>
                  {RSVP_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {RSVP_STATUS_LABELS[status]}
                    </option>
                  ))}
                </select>
              </div>

              {pages > 1 && (
                <div
                  ref={listStart}
                  tabIndex={-1}
                  className="mt-4 flex scroll-mt-24 flex-wrap items-center justify-between gap-2 rounded-lg text-sm"
                >
                  <span role="status" className="text-muted-foreground">
                    קבוצות{" "}
                    <bdi dir="ltr">
                      {offset + 1}–{offset + visible.length}
                    </bdi>{" "}
                    מתוך {rows.length}
                  </span>
                  <select
                    aria-label="עמוד אישורי הגעה"
                    className="min-h-11 rounded-xl border border-input bg-background px-3"
                    value={currentPage}
                    onChange={(event) => setPage(Number(event.target.value))}
                  >
                    {Array.from({ length: pages }, (_, index) => (
                      <option key={index} value={index}>
                        עמוד {index + 1} מתוך {pages}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {rows.length === 0 ? (
                <div className="mt-4 rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                  {filter === "unanswered" && !search.trim()
                    ? "אין קבוצות שממתינות לתשובה."
                    : "אין קבוצות להזמנה שתואמות לחיפוש."}
                </div>
              ) : (
                <>
                  <div className="mt-4 hidden overflow-x-auto lg:block">
                    <table className="w-full text-right text-sm">
                      <thead className="border-b border-border text-xs text-muted-foreground">
                        <tr>
                          <th className="py-2">קבוצה</th>
                          <th>הוזמנו</th>
                          <th>אישרו</th>
                          <th>סטטוס</th>
                          <th>תגובה</th>
                          <th>יצירת קשר</th>
                          <th>קישור</th>
                          <th>פעולות</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visible.map((row) => (
                          <RsvpTableRow
                            key={row.guest_id}
                            row={row}
                            readOnly={readOnly}
                            onBlocked={blockEdit}
                            onEdit={() => setEditing(row)}
                            onLink={() => setLinkGuestId(row.guest_id)}
                            onContact={() => void rsvp.markContact(row.guest_id)}
                            onReminder={() => void rsvp.markReminder(row.guest_id)}
                            contactBusy={rsvp.isContactPending(row.guest_id, "contact")}
                            reminderBusy={rsvp.isContactPending(row.guest_id, "reminder")}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-4 grid gap-3 lg:hidden">
                    {visible.map((row) => (
                      <RsvpCard
                        key={row.guest_id}
                        row={row}
                        readOnly={readOnly}
                        onBlocked={blockEdit}
                        onEdit={() => setEditing(row)}
                        onLink={() => setLinkGuestId(row.guest_id)}
                        onContact={() => void rsvp.markContact(row.guest_id)}
                        onReminder={() => void rsvp.markReminder(row.guest_id)}
                        contactBusy={rsvp.isContactPending(row.guest_id, "contact")}
                        reminderBusy={rsvp.isContactPending(row.guest_id, "reminder")}
                      />
                    ))}
                  </div>
                </>
              )}
              {pages > 1 && (
                <nav aria-label="דפדוף באישורי הגעה" className="mt-4 flex justify-between gap-2">
                  <Button
                    variant="outline"
                    className="min-h-11"
                    disabled={currentPage === 0}
                    onClick={() => goToPage(currentPage - 1)}
                  >
                    העמוד הקודם
                  </Button>
                  <Button
                    variant="outline"
                    className="min-h-11"
                    disabled={currentPage + 1 >= pages}
                    onClick={() => goToPage(currentPage + 1)}
                  >
                    העמוד הבא
                  </Button>
                </nav>
              )}
            </section>
          </div>
        )}
      </main>

      {canView && editing && (
        <RsvpEditDialog
          key={editing.guest_id}
          initialRow={editing}
          initialCollectDietary={rsvp.settings.rsvp_collect_dietary}
          readOnly={readOnly}
          onClose={() => setEditing(null)}
          onBlocked={blockEdit}
          onSubmit={rsvp.setState}
          onReload={rsvp.reloadReply}
        />
      )}
      {linkGuest && (
        <RsvpLinkDialog
          key={`${linkGuest.guest_id}:${readOnly}`}
          row={linkGuest}
          verified={rsvp.rowsVerified}
          refreshError={!!rsvp.rowsRefreshError}
          onRefresh={rsvp.refresh}
          eventName={workspace.activeWorkspace?.event_name ?? null}
          readOnly={readOnly}
          onClose={() => setLinkGuestId(null)}
          onBlocked={blockEdit}
          onIssue={async (guestId) => {
            const issued = await rsvp.issueLink(guestId);
            if (issued) setLinkMutationVersion((current) => current + 1);
            return issued;
          }}
          onRevoke={async (guestId) => {
            const revoked = await rsvp.revokeLink(guestId);
            if (revoked) setLinkMutationVersion((current) => current + 1);
            return revoked;
          }}
        />
      )}
      <UpgradeDialog
        open={!!upgradeReason}
        reason={upgradeReason ?? "generic"}
        onClose={() => setUpgradeReason(null)}
      />
    </div>
  );
}

function Stats({ stats }: { stats: RsvpStats }) {
  const items = [
    ["הוזמנו", stats.invited, "אנשים"],
    ["אישרו", stats.confirmed, "אנשים"],
    ["לא מגיעים", stats.declined, "אנשים"],
    ["ממתינים", stats.awaiting, "אנשים"],
    ["אישרו חלקית", stats.partialGroups, "קבוצות"],
    [
      "אחוז מענה",
      formatRsvpResponseRate(stats),
      stats.groups ? `${stats.respondedGroups}/${stats.groups} קבוצות` : "",
    ],
  ];
  return (
    <section
      className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-6"
      aria-label="סיכום אישורי הגעה"
    >
      {items.map(([label, value, unit]) => (
        <div key={label} className="rounded-2xl bg-card p-3 ring-1 ring-border sm:p-4">
          <div className="text-xs text-muted-foreground">{label}</div>
          <div className="mt-1 font-display text-2xl text-foreground">{value}</div>
          <div className="text-[11px] text-muted-foreground">{unit}</div>
        </div>
      ))}
    </section>
  );
}

function RsvpTableRow(props: {
  row: RsvpRow;
  readOnly: boolean;
  onEdit: () => void;
  onLink: () => void;
  onContact: () => void;
  onReminder: () => void;
  onBlocked: () => void;
  contactBusy: boolean;
  reminderBusy: boolean;
}) {
  const { row } = props;
  return (
    <tr className="border-b border-border last:border-0">
      <td className="py-3">
        <div className="font-medium">{row.guest_name}</div>
        <div className="text-xs text-muted-foreground" dir="ltr">
          {[row.guest_phone, row.guest_email].filter(Boolean).join(" · ")}
        </div>
      </td>
      <td>{row.group_size}</td>
      <td>{row.confirmed_count ?? "—"}</td>
      <td>
        <StatusBadge status={row.status} />
      </td>
      <td>{formatRsvpDate(row.responded_at)}</td>
      <td>
        <div className="text-xs">אחרון: {formatRsvpDate(row.last_contact_at)}</div>
        <div className="text-xs text-muted-foreground">
          תזכורת: {formatRsvpDate(row.last_reminder_at)}
        </div>
      </td>
      <td>{row.link_active ? "פעיל" : row.link_revoked_at ? "בוטל" : "אין פעיל"}</td>
      <td>
        <div className="flex flex-wrap gap-1">
          <IconButton label="עריכה" onClick={props.onEdit} icon={<Pencil size={14} />} />
          <IconButton label="קישור" onClick={props.onLink} icon={<LinkIcon size={14} />} />
          <IconButton
            label="סימון שנשלח"
            onClick={props.readOnly ? props.onBlocked : props.onContact}
            disabled={props.contactBusy}
            icon={
              props.contactBusy ? (
                <Loader2 className="animate-spin" size={14} />
              ) : (
                <Send size={14} />
              )
            }
          />
          <IconButton
            label="תזכורת"
            onClick={props.readOnly ? props.onBlocked : props.onReminder}
            disabled={props.reminderBusy}
            icon={
              props.reminderBusy ? (
                <Loader2 className="animate-spin" size={14} />
              ) : (
                <MessageCircle size={14} />
              )
            }
          />
        </div>
      </td>
    </tr>
  );
}

function RsvpCard(props: {
  row: RsvpRow;
  readOnly: boolean;
  onEdit: () => void;
  onLink: () => void;
  onContact: () => void;
  onReminder: () => void;
  onBlocked: () => void;
  contactBusy: boolean;
  reminderBusy: boolean;
}) {
  const { row } = props;
  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="font-semibold">{row.guest_name}</div>
          <div className="text-xs text-muted-foreground">
            הוזמנו {row.group_size} · אישרו {row.confirmed_count ?? "—"}
          </div>
        </div>
        <StatusBadge status={row.status} />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-muted-foreground">
        <span>תגובה: {formatRsvpDate(row.responded_at)}</span>
        <span>קשר: {formatRsvpDate(row.last_contact_at)}</span>
        <span className="col-span-2">תזכורת: {formatRsvpDate(row.last_reminder_at)}</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={props.onEdit}>
          <Pencil size={14} /> עריכה
        </Button>
        <Button variant="outline" size="sm" onClick={props.onLink}>
          <LinkIcon size={14} /> קישור
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={props.readOnly ? props.onBlocked : props.onContact}
          disabled={props.contactBusy}
        >
          {props.contactBusy ? <Loader2 className="animate-spin" size={14} /> : <Send size={14} />}
          סומן שנשלח
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={props.readOnly ? props.onBlocked : props.onReminder}
          disabled={props.reminderBusy}
        >
          {props.reminderBusy ? (
            <Loader2 className="animate-spin" size={14} />
          ) : (
            <MessageCircle size={14} />
          )}
          תזכורת
        </Button>
      </div>
    </div>
  );
}

function editDraft(row: RsvpRow): EditDraft {
  return {
    status: row.status,
    confirmedCount: row.confirmed_count,
    note: row.note ?? "",
    dietaryNotes: row.dietary_notes ?? "",
  };
}

function RsvpEditDialog({
  initialRow,
  initialCollectDietary,
  readOnly,
  onClose,
  onBlocked,
  onSubmit,
  onReload,
}: {
  initialRow: RsvpRow;
  initialCollectDietary: boolean;
  readOnly: boolean;
  onClose: () => void;
  onBlocked: () => void;
  onSubmit: ReturnType<typeof useRsvp>["setState"];
  onReload: ReturnType<typeof useRsvp>["reloadReply"];
}) {
  const [baseline, setBaseline] = useState({
    row: initialRow,
    collectDietary: initialCollectDietary,
  });
  const { row, collectDietary } = baseline;
  const [draft, setDraft] = useState(() => editDraft(initialRow));
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);

  async function reload() {
    const latest = await onReload(row.guest_id);
    if (!latest) return false;
    setBaseline(latest);
    setDraft(editDraft(latest.row));
    setConflict(false);
    return true;
  }

  const validation = validateConfirmedCount(draft.status, row.group_size, draft.confirmedCount);
  const submit = async () => {
    if (readOnly) {
      onBlocked();
      return;
    }
    if (validation || conflict || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    try {
      const result = await onSubmit({
        row,
        collectDietary,
        ...draft,
        confirmedCount:
          draft.status === "confirmed"
            ? row.group_size
            : draft.status === "declined"
              ? 0
              : draft.status === "partially_confirmed"
                ? draft.confirmedCount
                : null,
      });
      if (result === "conflict") setConflict(true);
      if (result === "saved") onClose();
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent dir="rtl" className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>עריכת RSVP · {row.guest_name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Field label="סטטוס">
            <select
              value={draft.status}
              onChange={(event) => setDraft({ ...draft, status: event.target.value as RsvpStatus })}
              disabled={readOnly || saving || conflict}
              className="min-h-11 w-full rounded-xl border border-input bg-background px-3"
            >
              {RSVP_STATUSES.map((status) => (
                <option
                  key={status}
                  value={status}
                  disabled={status === "partially_confirmed" && row.group_size <= 1}
                >
                  {RSVP_STATUS_LABELS[status]}
                </option>
              ))}
            </select>
          </Field>
          {draft.status === "partially_confirmed" && (
            <Field label={`מספר מאשרים מתוך ${row.group_size}`}>
              <input
                type="number"
                min={1}
                aria-invalid={!!validation}
                aria-describedby={validation ? "manual-count-error" : undefined}
                max={Math.max(row.group_size - 1, 1)}
                value={draft.confirmedCount ?? ""}
                onChange={(event) =>
                  setDraft({ ...draft, confirmedCount: Number(event.target.value) || null })
                }
                disabled={readOnly || saving || conflict}
                className="min-h-11 w-full rounded-xl border border-input bg-background px-3"
              />
            </Field>
          )}
          {validation && (
            <p id="manual-count-error" role="alert" className="text-sm text-destructive">
              {validation}
            </p>
          )}
          <Field label="הערה">
            <textarea
              value={draft.note}
              onChange={(event) => setDraft({ ...draft, note: event.target.value })}
              disabled={readOnly || saving || conflict}
              maxLength={1000}
              className="min-h-24 w-full rounded-xl border border-input bg-background p-3"
            />
          </Field>
          {collectDietary && (
            <Field label="הערות תזונתיות">
              <textarea
                value={draft.dietaryNotes}
                onChange={(event) => setDraft({ ...draft, dietaryNotes: event.target.value })}
                disabled={readOnly || saving || conflict}
                maxLength={1000}
                className="min-h-24 w-full rounded-xl border border-input bg-background p-3"
              />
            </Field>
          )}
          <div className="rounded-xl bg-secondary/60 p-3 text-xs text-muted-foreground">
            תגובה: {formatRsvpDate(row.responded_at)} · נשלח: {formatRsvpDate(row.sent_at)} · קשר:{" "}
            {formatRsvpDate(row.last_contact_at)}
          </div>
          {conflict && <RsvpReplyConflict onReload={reload} />}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => void submit()} disabled={saving || conflict || !!validation}>
              {saving ? <Loader2 className="animate-spin" /> : <Check />}
              שמירה
            </Button>
            <Button variant="outline" onClick={onClose} disabled={saving}>
              סגירה
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RsvpLinkDialog({
  row,
  eventName,
  readOnly,
  verified,
  refreshError,
  onRefresh,
  onClose,
  onBlocked,
  onIssue,
  onRevoke,
}: {
  row: RsvpRow;
  eventName: string | null;
  readOnly: boolean;
  verified: boolean;
  refreshError: boolean;
  onRefresh: () => Promise<boolean>;
  onClose: () => void;
  onBlocked: () => void;
  onIssue: (guestId: string) => Promise<{ guest_id: string; token: string; expires_at: string }>;
  onRevoke: (guestId: string) => Promise<boolean>;
}) {
  const [issued, setIssued] = useState<{ guestId: string; url: string; expiresAt: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const mounted = useRef(false);
  const [clock, setClock] = useState(Date.now);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!issued) return;
    const delay = nextCampaignLinkExpiryDelay([issued]);
    if (delay === null) {
      setIssued(null);
      return;
    }
    const timer = window.setTimeout(() => setClock(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [issued, clock]);

  // The raw URL exists only in this guest's open dialog. Reuse the campaign
  // check so replacement or revocation in another session invalidates it too.
  const link =
    !busy &&
    verified &&
    !readOnly &&
    issued?.guestId === row.guest_id &&
    matchesCurrentRsvpLink(issued, row)
      ? issued.url
      : null;
  const message = link ? buildWhatsappMessage({ guestName: row.guest_name, eventName, link }) : "";
  const phone = normalizePhoneForWhatsapp(row.guest_phone);
  const whatsappUrl =
    phone && link ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}` : null;

  async function changeLink(action: "issue" | "revoke") {
    if (readOnly) return onBlocked();
    if (pending.current || !verified) return;
    if (action === "revoke") {
      if (!row.link_active || !confirm("לבטל את הקישור הפעיל?")) return;
    } else if (row.link_active && !confirm("יצירת קישור חדש תבטל את הקישור הפעיל הקיים. להמשיך?"))
      return;

    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "revoke") {
        const revoked = await onRevoke(row.guest_id);
        if (!mounted.current) return;
        if (!revoked) {
          setError("לא הצלחנו לאמת את ביטול הקישור. בדקו את מצב הקבוצה לפני ניסיון נוסף.");
          return;
        }
        setIssued(null);
        toast.success("הקישור בוטל");
      } else {
        const result = await onIssue(row.guest_id);
        if (!mounted.current) return;
        if (result.guest_id !== row.guest_id) throw new Error("Unexpected RSVP recipient");
        setIssued({
          guestId: result.guest_id,
          url: `${window.location.origin}/rsvp/${encodeURIComponent(result.token)}`,
          expiresAt: result.expires_at,
        });
      }
    } catch {
      if (mounted.current)
        setError("לא הצלחנו לאמת את השינוי. בדקו את מצב הקבוצה לפני ניסיון נוסף.");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending.current) onClose();
      }}
    >
      <DialogContent
        dir="rtl"
        className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-2xl text-right sm:rounded-2xl"
      >
        <DialogHeader className="min-w-0 pr-6 text-right sm:text-right">
          <DialogTitle className="leading-snug [overflow-wrap:anywhere]">
            קישור אישי · {row.guest_name}
          </DialogTitle>
          <DialogDescription>
            כל מי שיקבל את הקישור יוכל להשיב בשם הקבוצה. שתפו אותו רק עם המוזמנים שלה.
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4">
          {refreshError ? (
            <div role="alert" className="space-y-2 text-sm">
              <p>מצב הקישור אינו מעודכן. רעננו את הרשימה לפני השיתוף.</p>
              <Button variant="outline" onClick={() => void onRefresh()}>
                רענון הרשימה
              </Button>
            </div>
          ) : (
            <div
              role="status"
              className="rounded-xl bg-secondary/60 p-3 text-sm text-muted-foreground"
            >
              {busy || !verified
                ? "בודקים את מצב הקישור…"
                : row.link_active
                  ? `הקישור פעיל עד ${formatRsvpDate(row.link_expires_at)}.${link ? "" : " כדי לקבל קישור להעתקה, צרו קישור חדש."}`
                  : "אין קישור פעיל כרגע."}
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {link && (
            <div className="rounded-xl border border-gold/40 bg-gold/10 p-3">
              <p className="text-xs font-semibold text-foreground">
                הקישור מוצג כעת בלבד. לאחר סגירת החלון יהיה צורך ליצור קישור חדש כדי להעתיק אותו
                שוב.
              </p>
              <p className="mt-3 whitespace-pre-line text-sm [overflow-wrap:anywhere]">
                {message.slice(0, -link.length).trimEnd()}
              </p>
              <input
                aria-label="קישור אישי לאישור הגעה"
                readOnly
                dir="ltr"
                value={link}
                className="mt-2 min-h-10 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-xs"
              />
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void copyText(link, "הקישור הועתק")}
                >
                  <Copy size={14} /> העתק קישור
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void copyText(message, "ההודעה הועתקה")}
                >
                  <MessageCircle size={14} /> העתק הודעה
                </Button>
                {whatsappUrl && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => window.open(whatsappUrl, "_blank", "noopener,noreferrer")}
                  >
                    <ExternalLink size={14} /> פתיחת WhatsApp
                  </Button>
                )}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                {phone ? (
                  <>
                    מספר היעד ב־WhatsApp <bdi dir="ltr">+{phone}</bdi>
                  </>
                ) : (
                  "חסר מספר טלפון תקין. אפשר להעתיק את ההודעה או לעדכן את המספר במוזמנים."
                )}
              </p>
            </div>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => void changeLink("issue")} disabled={busy || !verified}>
              {busy ? <Loader2 className="animate-spin" /> : <LinkIcon />}
              {row.link_active ? "קישור חדש" : "יצירת קישור אישי"}
            </Button>
            <Button
              variant="outline"
              onClick={() => void changeLink("revoke")}
              disabled={busy || !verified || !row.link_active}
            >
              <Trash2 size={14} /> ביטול קישור
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            העתקה או פתיחת WhatsApp לא יסמנו שההודעה נשלחה. אחרי השליחה תוכלו לסמן זאת ברשימה.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StatusBadge({ status }: { status: RsvpStatus }) {
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ${RSVP_STATUS_VARIANTS[status]}`}
    >
      {RSVP_STATUS_LABELS[status]}
    </span>
  );
}

function IconButton({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-background hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-60"
    >
      {icon}
    </button>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-sm font-medium text-foreground">
      <span className="mb-1 block">{label}</span>
      {children}
    </label>
  );
}

function Banner({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-xl border border-gold/30 bg-gold/10 p-3 text-sm">
      <span className="font-semibold">{title}</span> · {text}
    </div>
  );
}

function State({
  title,
  loading,
  action,
}: {
  title: string;
  loading?: boolean;
  action?: () => void;
}) {
  return (
    <div className="rounded-2xl bg-card p-8 text-center ring-1 ring-border">
      {loading && <Loader2 className="mx-auto mb-3 size-7 animate-spin text-rose" />}
      <h1 className="font-display text-2xl text-foreground">{title}</h1>
      {action && (
        <Button className="mt-4" onClick={action}>
          נסה שוב
        </Button>
      )}
    </div>
  );
}

async function copyText(text: string, success: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(success);
  } catch {
    toast.error("ההעתקה נכשלה");
  }
}
