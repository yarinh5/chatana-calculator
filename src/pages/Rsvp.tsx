import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { isUnansweredNotice } from "@/lib/notifications";
import {
  Check,
  Link as LinkIcon,
  Loader2,
  Bell,
  Pencil,
  RefreshCw,
  Search,
  PhoneCall,
  Settings,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AppTopBar } from "@/components/AppTopBar";
import { InvitationLinkNotice } from "@/components/InvitationLinkNotice";
import { RsvpShare } from "@/components/rsvp/RsvpShare";
import { WeddingDetailControl } from "@/components/wedding/WeddingDetailControl";
import { CampaignHistory } from "@/components/rsvp/CampaignHistory";
import { RsvpReplyConflict, RsvpSaveUnverified } from "@/components/rsvp/RsvpReplyConflict";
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
import {
  matchesCurrentRsvpLink,
  nextCampaignLinkExpiryDelay,
  type IssuedRsvpLink,
} from "@/lib/rsvp-campaign";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  RSVP_STATUS_LABELS,
  RSVP_LINK_CONFLICT,
  RSVP_STATUS_VARIANTS,
  RSVP_STATUSES,
  RSVP_UNCHANGED,
  buildWhatsappMessage,
  expectedRsvpReply,
  formatRsvpDate,
  formatRsvpResponseRate,
  getConfirmedCountForStatus,
  isUnansweredRsvp,
  normalizePhoneForWhatsapp,
  rsvpLinkChangePrompt,
  rsvpReplyDraft,
  validateConfirmedCount,
  verifyRsvpReply,
  type RsvpRow,
  type RsvpStats,
  type RsvpStatus,
} from "@/lib/rsvp";
import type { UpgradeReason } from "@/lib/subscription";

type StatusFilter = RsvpStatus | "all" | "unanswered";
const PAGE_SIZE = 50;
const byName = new Intl.Collator("he-IL", { numeric: true });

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
  const { refresh: refreshRsvp } = rsvp;
  const { refresh: refreshEvent } = workspace;
  const refreshWithEvent = useCallback(async () => {
    try {
      const [ready] = await Promise.all([refreshRsvp(), withRequestDeadline(refreshEvent)]);
      return ready;
    } catch {
      return false;
    }
  }, [refreshRsvp, refreshEvent]);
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
  const [campaignDraft, setCampaignDraft] = useState<{ reminderGuestIds?: string[] } | null>(null);
  const campaignLeaveGuard = useRef<(() => boolean) | null>(null);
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
              <Button variant="outline" onClick={() => void refreshWithEvent()}>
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
              (campaignDraft ? (
                <RsvpCampaignDraft
                  leaveGuard={campaignLeaveGuard}
                  key={eventId + (canEdit || retryCampaignSubscription ? "-edit" : "-view")}
                  onRetrySubscription={retryCampaignSubscription}
                  eventId={eventId}
                  initialAudience={filter === "unanswered" ? "awaiting_only" : "all"}
                  reminderGuestIds={
                    canEdit || retryCampaignSubscription
                      ? campaignDraft.reminderGuestIds
                      : undefined
                  }
                  rows={rsvp.rows}
                  rowsSourceReady={!rsvp.rowsRefreshError}
                  rowsRefreshing={!rsvp.rowsVerified && !rsvp.rowsRefreshError}
                  onRetryRows={refreshWithEvent}
                  canEdit={canEdit}
                  canViewGuests={workspace.can("guests_view")}
                  weddingDate={workspace.activeWorkspace?.wedding_date ?? null}
                  replacingLink={rsvp.replacingLink}
                  onIssueLink={rsvp.issueLink}
                  onClose={() => setCampaignDraft(null)}
                />
              ) : (
                <>
                  <Button variant="outline" onClick={() => setCampaignDraft({})}>
                    טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד
                  </Button>
                  {campaignReviewQA && (
                    <CampaignHistory
                      eventId={eventId}
                      canEdit={canEdit}
                      replies={{
                        rows: rsvp.rowsLoadedHere ? rsvp.rows : [],
                        ready: rsvp.rowsVerified,
                        failed: !!rsvp.rowsRefreshError,
                        refresh: rsvp.refresh,
                        prepareReminder: canEdit
                          ? (reminderGuestIds) => setCampaignDraft({ reminderGuestIds })
                          : undefined,
                      }}
                    />
                  )}
                </>
              ))}

            <section className="rounded-2xl bg-card p-4 ring-1 ring-border">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 font-semibold text-foreground">
                  <Settings size={18} />
                  הגדרות RSVP
                </div>
                {rsvp.settingsUnavailable ? (
                  <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
                    <span>לא הצלחנו לבדוק אם איסוף הערות התזונה פעיל.</span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={rsvp.settingsBusy}
                      onClick={() => void rsvp.retrySettings()}
                    >
                      <RefreshCw size={14} />
                      בדיקת ההגדרה
                    </Button>
                  </div>
                ) : (
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      disabled={rsvp.settingsBusy}
                      aria-busy={rsvp.settingsBusy}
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
                )}
              </div>
            </section>

            <section className="rounded-2xl bg-card p-4 ring-1 ring-border">
              {rsvp.rowsRefreshError ? (
                <div
                  role="alert"
                  className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-secondary p-3 text-sm"
                >
                  <span>רשימת אישורי ההגעה אינה מעודכנת. רעננו אותה לפני סימון פנייה נוספת.</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={rsvp.refreshing}
                    onClick={() => void rsvp.refresh()}
                  >
                    <RefreshCw size={14} />
                    רענון אישורי ההגעה
                  </Button>
                </div>
              ) : canEdit && rsvp.rows.length > 0 ? (
                <p className="mb-3 text-sm text-muted-foreground">
                  סמנו פניות ותזכורות שכבר שלחתם. הסימון מעדכן את הרשימה בלבד.
                </p>
              ) : null}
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
                            onContact={() => void rsvp.markContact(row, "contact")}
                            onReminder={() => void rsvp.markContact(row, "reminder")}
                            pendingMark={rsvp.pendingContacts.get(row.guest_id)}
                            markingDisabled={
                              !!rsvp.rowsRefreshError || rsvp.pendingContacts.has(row.guest_id)
                            }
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
                        onContact={() => void rsvp.markContact(row, "contact")}
                        onReminder={() => void rsvp.markContact(row, "reminder")}
                        pendingMark={rsvp.pendingContacts.get(row.guest_id)}
                        markingDisabled={
                          !!rsvp.rowsRefreshError || rsvp.pendingContacts.has(row.guest_id)
                        }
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
          initialCollectDietary={!rsvp.settingsUnavailable && rsvp.settings.rsvp_collect_dietary}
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
          onIssue={rsvp.issueLink}
          onRevoke={rsvp.revokeLink}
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

type RsvpGroupProps = {
  row: RsvpRow;
  readOnly: boolean;
  onEdit: () => void;
  onLink: () => void;
  onContact: () => void;
  onReminder: () => void;
  onBlocked: () => void;
  pendingMark?: "contact" | "reminder";
  markingDisabled: boolean;
};

function RsvpTableRow(props: RsvpGroupProps) {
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
            label="סימון יצירת קשר"
            onClick={props.readOnly ? props.onBlocked : props.onContact}
            disabled={props.markingDisabled}
            icon={
              props.pendingMark === "contact" ? (
                <Loader2 className="animate-spin" size={14} />
              ) : (
                <PhoneCall size={14} />
              )
            }
          />
          <IconButton
            label="סימון תזכורת"
            onClick={props.readOnly ? props.onBlocked : props.onReminder}
            disabled={props.markingDisabled}
            icon={
              props.pendingMark === "reminder" ? (
                <Loader2 className="animate-spin" size={14} />
              ) : (
                <Bell size={14} />
              )
            }
          />
        </div>
      </td>
    </tr>
  );
}

function RsvpCard(props: RsvpGroupProps) {
  const { row } = props;
  const phone = normalizePhoneForWhatsapp(row.guest_phone);
  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <div className="font-semibold">{row.guest_name}</div>
          {phone && (
            <bdi dir="ltr" className="block w-fit text-sm tabular-nums text-muted-foreground">
              +{phone}
            </bdi>
          )}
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
          disabled={props.markingDisabled}
        >
          {props.pendingMark === "contact" ? (
            <Loader2 className="animate-spin" size={14} />
          ) : (
            <PhoneCall size={14} />
          )}
          סימון יצירת קשר
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={props.readOnly ? props.onBlocked : props.onReminder}
          disabled={props.markingDisabled}
        >
          {props.pendingMark === "reminder" ? (
            <Loader2 className="animate-spin" size={14} />
          ) : (
            <Bell size={14} />
          )}
          סימון תזכורת
        </Button>
      </div>
    </div>
  );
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
  const [draft, setDraft] = useState(() => rsvpReplyDraft(initialRow));
  const [conflict, setConflict] = useState(false);
  const [verifyOnly, setVerifyOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function reload() {
    const latest = await onReload(row.guest_id);
    if (!latest) return false;
    setBaseline(latest);
    setDraft(rsvpReplyDraft(latest.row));
    setConflict(false);
    return true;
  }

  const validation = validateConfirmedCount(draft.status, row.group_size, draft.confirmedCount);
  const fieldsDisabled = readOnly || saving || conflict || verifyOnly;
  const submit = async () => {
    if (readOnly && !verifyOnly) {
      onBlocked();
      return;
    }
    if (validation || conflict || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    try {
      const result = verifyOnly
        ? "uncertain"
        : await onSubmit({
            row,
            collectDietary,
            ...draft,
            confirmedCount: getConfirmedCountForStatus(
              draft.status,
              row.group_size,
              draft.confirmedCount,
            ),
          });
      if (!active.current) return;
      if (result === "uncertain") {
        const latest = await onReload(row.guest_id).catch(() => null);
        if (!active.current) return;
        setVerifyOnly(!latest);
        if (!latest) return;
        const check = verifyRsvpReply(
          expectedRsvpReply(row, collectDietary),
          draft,
          expectedRsvpReply(latest.row, latest.collectDietary),
        );
        if (check === "conflict") return setConflict(true);
        if (check === "unchanged") {
          toast.warning(RSVP_UNCHANGED);
          return;
        }
      } else if (result === "conflict") {
        setConflict(true);
        return;
      } else if (result !== "saved") return;
      toast.success("אישור ההגעה עודכן");
      onClose();
    } finally {
      submitting.current = false;
      if (active.current) setSaving(false);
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
              disabled={fieldsDisabled}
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
                disabled={fieldsDisabled}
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
              disabled={fieldsDisabled}
              maxLength={1000}
              className="min-h-24 w-full rounded-xl border border-input bg-background p-3"
            />
          </Field>
          {collectDietary && (
            <Field label="הערות תזונתיות">
              <textarea
                value={draft.dietaryNotes}
                onChange={(event) => setDraft({ ...draft, dietaryNotes: event.target.value })}
                disabled={fieldsDisabled}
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
          {verifyOnly && <RsvpSaveUnverified />}
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => void submit()} disabled={saving || conflict || !!validation}>
              {saving ? (
                <Loader2 className="animate-spin" />
              ) : verifyOnly ? (
                <RefreshCw />
              ) : (
                <Check />
              )}
              {verifyOnly ? "בדיקת השמירה" : "שמירה"}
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
  onIssue: (guest: RsvpRow) => Promise<IssuedRsvpLink>;
  onRevoke: (guest: RsvpRow) => Promise<void>;
}) {
  const [issued, setIssued] = useState<IssuedRsvpLink | null>(null);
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
    !busy && verified && !readOnly && issued && matchesCurrentRsvpLink(issued, row)
      ? issued.url
      : null;
  const message = link ? buildWhatsappMessage({ guestName: row.guest_name, eventName, link }) : "";
  const phone = normalizePhoneForWhatsapp(row.guest_phone);

  async function changeLink(action: "issue" | "revoke") {
    if (readOnly) return onBlocked();
    if (pending.current || !verified) return;
    if (action === "revoke" && !row.link_active) return;
    if (row.link_active && !window.confirm(rsvpLinkChangePrompt(row, action))) return;

    pending.current = true;
    setBusy(true);
    setIssued(null);
    setError("");
    try {
      if (action === "revoke") {
        await onRevoke(row);
        if (!mounted.current) return;
        toast.success("הקישור בוטל");
      } else {
        const result = await onIssue(row);
        if (!mounted.current) return;
        setIssued(result);
      }
    } catch (cause) {
      if (!mounted.current) return;
      setError(
        cause instanceof Error && cause.message === RSVP_LINK_CONFLICT
          ? RSVP_LINK_CONFLICT
          : "לא הצלחנו לאמת את השינוי. בדקו את מצב הקבוצה לפני ניסיון נוסף.",
      );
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
            {!link && verified && !refreshError && (
              <span className="mt-1 block">
                {phone ? (
                  <>
                    טלפון הקבוצה <bdi dir="ltr">+{phone}</bdi>
                  </>
                ) : (
                  `ללא טלפון תקין · הוזמנו ${row.group_size}`
                )}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4">
          <InvitationLinkNotice />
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
          {link && <RsvpShare key={issued?.linkId} link={link} message={message} phone={phone} />}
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
