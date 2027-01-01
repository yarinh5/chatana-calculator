import { Link, useNavigate, useLocation } from "react-router-dom";
import {
  BriefcaseBusiness,
  LayoutDashboard,
  Menu,
  type LucideIcon,
  ClipboardCheck,
  LogOut,
  Shield,
  Store,
  LayoutGrid,
  SlidersHorizontal,
  CalendarDays,
  Bell,
  Bus,
  FileText,
  Tags,
  User as UserIcon,
  Users,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/hooks/use-auth";
import { useGuestSettingsWarning } from "@/hooks/useGuestSettings";
import { useWorkspace, type WorkspaceCapability } from "@/hooks/useWorkspace";
import type { SubscriptionState } from "@/hooks/useSubscription";
import { formatDateHe } from "@/lib/subscription";

const workspaceRoleLabels: Record<string, string> = {
  editor: "עורך מלא",
  viewer: "צפייה בלבד",
  guest_manager: "ניהול מוזמנים",
  event_manager: "ניהול יום האירוע",
};

export function AppTopBar({
  subscription,
  sticky = true,
  beforeLeave,
}: {
  subscription?: SubscriptionState;
  sticky?: boolean;
  beforeLeave?: () => boolean;
}) {
  const { profile, isAdmin, signOut, signOutStatus } = useAuth();
  const { workspaces, activeEventId, activeWorkspace, can, selectWorkspace } = useWorkspace();
  const navigate = useNavigate();
  const location = useLocation();
  const onAdmin = location.pathname.startsWith("/admin");
  const hasUnsavedSettings = useGuestSettingsWarning(
    !onAdmin && location.pathname !== "/dashboard" && can("budget_edit") && !subscription?.isExpired
      ? activeEventId
      : null,
  );

  const planLabel = getPlanLabel(subscription);
  const urgentTrial = subscription?.isTrialActive && subscription.daysRemaining <= 7;
  const workspaceLabel = activeWorkspace
    ? `${activeWorkspace.event_name} · ${
        activeWorkspace.is_owner
          ? "שלי"
          : workspaceRoleLabels[activeWorkspace.workspace_role ?? ""] || "שותף"
      }`
    : null;
  const destinations: {
    to: string;
    label: string;
    icon: LucideIcon;
    permission: WorkspaceCapability;
  }[] = [
    {
      to: "/dashboard",
      label: can("budget_view") ? "סקירה ותקציב" : "סקירת האירוע",
      icon: LayoutDashboard,
      permission: "event_view",
    },
    { to: "/guests", label: "מוזמנים", icon: Users, permission: "guests_view" },
    { to: "/rsvp", label: "אישורי הגעה", icon: ClipboardCheck, permission: "rsvp_view" },
    { to: "/vendors", label: "ספקים", icon: Store, permission: "vendors_view" },
    { to: "/seating", label: "הושבה", icon: LayoutGrid, permission: "seating_view" },
    { to: "/tasks", label: "משימות", icon: CalendarDays, permission: "tasks_view" },
    { to: "/documents", label: "מסמכים", icon: FileText, permission: "documents_view" },
    { to: "/transport", label: "הסעות", icon: Bus, permission: "guests_view" },
    { to: "/notifications", label: "התראות", icon: Bell, permission: "event_view" },
    { to: "/scenarios", label: "סימולציות", icon: SlidersHorizontal, permission: "budget_view" },
    { to: "/market-prices", label: "מחירון", icon: Tags, permission: "budget_view" },
    { to: "/workspace", label: "שיתוף", icon: BriefcaseBusiness, permission: "workspace_manage" },
  ];
  const links: { to: string; label: string; icon: LucideIcon }[] = onAdmin
    ? [{ to: "/dashboard", label: "סקירת האירוע", icon: LayoutDashboard }]
    : destinations.filter(
        ({ to, permission }) =>
          can(permission) && location.pathname !== to && !location.pathname.startsWith(to + "/"),
      );
  if (isAdmin && !onAdmin) links.push({ to: "/admin", label: "ניהול", icon: Shield });
  const guardLink = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    if (beforeLeave && !beforeLeave()) event.preventDefault();
  };
  const logOut = async () => {
    if (beforeLeave && !beforeLeave()) return;
    if (await signOut()) navigate("/login", { replace: true });
  };

  return (
    <nav
      aria-label="ניווט באירוע"
      dir="rtl"
      className={`no-print border-b border-border bg-card/95 backdrop-blur ${sticky ? "sticky top-0 z-40" : ""}`}
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4 md:px-6 lg:flex-nowrap lg:py-3">
        <Link
          to="/"
          onClick={guardLink}
          aria-label="Wedding Budget IL"
          className="shrink-0 whitespace-nowrap rounded font-display text-base text-foreground focus-visible:ring-2 focus-visible:ring-ring sm:text-lg"
        >
          <span className="sm:hidden">💍 WB IL</span>
          <span className="hidden sm:inline">💍 Wedding Budget IL</span>
        </Link>
        <div className="contents lg:flex lg:flex-wrap lg:items-center lg:justify-end lg:gap-2">
          {links.map(({ to, label, icon: Icon }) => (
            <Link
              key={to}
              to={to}
              onClick={guardLink}
              className={`hidden min-h-9 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-foreground ring-1 focus-visible:ring-2 focus-visible:ring-ring lg:inline-flex ${to === "/admin" ? "bg-gold/15 ring-gold/40 hover:bg-gold/25" : "bg-secondary ring-border hover:bg-secondary/80"}`}
            >
              <Icon size={14} aria-hidden="true" /> {label}
            </Link>
          ))}
          {workspaces.length > 1 ? (
            <select
              aria-label="בחירת Workspace"
              title={workspaceLabel ?? undefined}
              value={activeEventId ?? ""}
              onChange={(event) => {
                if (event.target.value !== activeEventId && (!beforeLeave || beforeLeave()))
                  selectWorkspace(event.target.value);
              }}
              className="order-last min-h-10 w-full min-w-0 rounded-full border border-border bg-card px-3 text-xs text-foreground contain-paint sm:order-none sm:w-auto sm:max-w-[190px] lg:min-h-9"
            >
              {workspaces.map((workspace) => (
                <option key={workspace.event_id} value={workspace.event_id}>
                  {workspace.event_name}
                  {workspace.is_owner ? " · שלי" : ""}
                </option>
              ))}
            </select>
          ) : (
            workspaceLabel && (
              <div className="hidden max-w-[190px] truncate rounded-full bg-secondary px-3 py-1.5 text-xs text-muted-foreground lg:inline-flex">
                <span className="truncate">{workspaceLabel}</span>
              </div>
            )
          )}
          <div className="hidden max-w-[180px] items-center gap-1.5 truncate rounded-full bg-secondary px-3 py-1.5 text-xs text-muted-foreground lg:inline-flex">
            <UserIcon size={14} aria-hidden="true" />
            <span className="truncate">{profile?.full_name ?? profile?.email}</span>
          </div>
          {planLabel && (
            <Link
              to="/pricing"
              onClick={guardLink}
              className={`inline-flex min-h-10 min-w-0 max-w-[calc(100%-10rem)] items-center truncate rounded-full px-2 py-1.5 text-xs font-semibold ring-1 focus-visible:ring-2 focus-visible:ring-ring sm:max-w-none sm:px-3 lg:min-h-9 ${
                subscription?.isExpired
                  ? "bg-destructive/10 text-destructive ring-destructive/30"
                  : urgentTrial
                    ? "bg-gold/20 text-foreground ring-gold/50"
                    : "bg-card text-muted-foreground ring-border hover:bg-secondary"
              }`}
            >
              <span className="truncate">{planLabel}</span>
            </Link>
          )}
          <button
            type="button"
            onClick={logOut}
            disabled={signOutStatus === "pending"}
            className="hidden min-h-9 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring lg:inline-flex"
          >
            <LogOut size={14} aria-hidden="true" /> התנתק
          </button>
          <DropdownMenu dir="rtl" key={activeEventId}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-full border border-border bg-secondary px-3 text-xs font-semibold text-foreground focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
              >
                <Menu size={16} aria-hidden="true" /> תפריט
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              sideOffset={8}
              align="end"
              className="w-56 max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5 motion-reduce:animate-none!"
            >
              {links.map(({ to, label, icon: Icon }) => (
                <DropdownMenuItem key={to} asChild className="min-h-11 cursor-pointer rounded-lg">
                  <Link to={to} onClick={guardLink}>
                    <Icon aria-hidden="true" /> {label}
                  </Link>
                </DropdownMenuItem>
              ))}
              {links.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem
                onSelect={logOut}
                disabled={signOutStatus === "pending"}
                className="min-h-11 cursor-pointer rounded-lg"
              >
                <LogOut aria-hidden="true" /> התנתק
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {signOutStatus === "failed" && (
        <div
          role="alert"
          className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 border-t border-border px-4 py-1 text-sm"
        >
          <span className="text-destructive">ההתנתקות נכשלה. החשבון עדיין מחובר במכשיר הזה.</span>
          <button type="button" className="min-h-11 font-semibold underline" onClick={logOut}>
            נסו להתנתק שוב
          </button>
        </div>
      )}
      {hasUnsavedSettings && (
        <div
          role="alert"
          className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 border-t border-border px-4 py-1 text-sm"
        >
          <span>הגדרות האורחים לא נשמרו. החישובים כאן מבוססים על הנתונים השמורים.</span>
          <Link
            to="/dashboard"
            onClick={guardLink}
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
          >
            חזרה לתקציב
          </Link>
        </div>
      )}
    </nav>
  );
}

function getPlanLabel(subscription?: SubscriptionState) {
  if (!subscription || subscription.loading) return null;
  if (subscription.isPremiumActive) {
    return `Premium · פעיל עד ${formatDateHe(subscription.expiresAt)}`;
  }
  if (subscription.isTrialActive) return `ניסיון חינם · ${subscription.daysRemaining} ימים`;
  if (subscription.isExpired) return "פג תוקף";
  return null;
}
