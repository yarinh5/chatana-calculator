import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Loader2, RefreshCw, Link as LinkIcon, Trash2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { AppTopBar } from "@/components/AppTopBar";
import { InvitationLinkNotice } from "@/components/InvitationLinkNotice";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useWorkspace } from "@/hooks/useWorkspace";
import { useSubscription } from "@/hooks/useSubscription";
import { useAuth } from "@/hooks/use-auth";

type WorkspaceRole = Database["public"]["Enums"]["workspace_role"];
type MemberRow = Database["public"]["Functions"]["list_workspace_members"]["Returns"][number];
type InvitationRow =
  Database["public"]["Functions"]["list_pending_event_invitations"]["Returns"][number];
type OwnerRow = Database["public"]["Functions"]["get_workspace_owner"]["Returns"][number];
type GeneratedInvite = { id: string; link: string; expiresAt: string };

function isCurrent(invite: GeneratedInvite, rows: InvitationRow[]) {
  return (
    Date.parse(invite.expiresAt) > Date.now() &&
    rows.some(
      (row) =>
        row.invitation_id === invite.id &&
        row.status === "pending" &&
        row.expires_at === invite.expiresAt,
    )
  );
}

const roleLabels: Record<WorkspaceRole, string> = {
  editor: "עורך מלא",
  viewer: "צפייה בלבד",
  guest_manager: "ניהול מוזמנים",
  event_manager: "ניהול יום האירוע",
};

const roles = Object.keys(roleLabels) as WorkspaceRole[];

export default function Workspace() {
  const { user } = useAuth();
  const { activeEventId, can, isOwner } = useWorkspace();
  // A return to the same event is a new editing session. Never reuse its old link or form.
  const allowed = isOwner || can("workspace_manage");
  const scope = [user?.id, activeEventId, allowed].join(":");
  return <WorkspaceManagement key={scope} userId={user?.id} allowed={allowed} />;
}

function WorkspaceManagement({ userId, allowed }: { userId?: string; allowed: boolean }) {
  const { activeWorkspace, activeEventId, loading, error, refresh } = useWorkspace();
  const subscription = useSubscription(activeEventId, { includeExpenseCount: false });
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedInvite | null>(null);
  const [expiryTick, tick] = useState(0);
  const actionInFlight = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const workspaceQuery = useQuery({
    queryKey: ["workspace-management", userId, activeEventId],
    enabled: !!activeEventId && allowed,
    refetchInterval: 60_000,
    refetchOnWindowFocus: "always",
    retry: false,
    queryFn: async ({ signal }) => {
      if (!activeEventId) return { owner: null, members: [], invitations: [] };
      const [ownerResult, membersResult, invitationsResult] = await Promise.all([
        supabase.rpc("get_workspace_owner", { _event_id: activeEventId }).abortSignal(signal),
        supabase.rpc("list_workspace_members", { _event_id: activeEventId }).abortSignal(signal),
        supabase
          .rpc("list_pending_event_invitations", { _event_id: activeEventId })
          .abortSignal(signal),
      ]);
      if (ownerResult.error) throw ownerResult.error;
      if (membersResult.error) throw membersResult.error;
      if (invitationsResult.error) throw invitationsResult.error;
      return {
        owner: ((ownerResult.data ?? [])[0] ?? null) as OwnerRow | null,
        members: (membersResult.data ?? []) as MemberRow[],
        invitations: (invitationsResult.data ?? []) as InvitationRow[],
      };
    },
  });

  const { refetch } = workspaceQuery;
  useEffect(() => {
    if (!allowed || !activeEventId) return;
    // TanStack listens for visibility changes, but a visible window can regain focus too.
    const onFocus = () => {
      if (!document.hidden) void refetch({ cancelRefetch: false });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [activeEventId, allowed, refetch]);

  const reload = useCallback(async () => {
    await Promise.all([refetch(), refresh()]);
  }, [refresh, refetch]);

  const now = Date.now();
  const invitations = (workspaceQuery.data?.invitations ?? []).filter(
    (row) => row.status === "pending" && Date.parse(row.expires_at) > now,
  );
  const nextExpiry = invitations.reduce(
    (nearest, row) => Math.min(nearest, Date.parse(row.expires_at)),
    generated ? Date.parse(generated.expiresAt) : Infinity,
  );
  const current = generated && workspaceQuery.isSuccess && isCurrent(generated, invitations);
  useEffect(() => {
    if (
      generated &&
      (Date.parse(generated.expiresAt) <= Date.now() || (workspaceQuery.isSuccess && !current))
    ) {
      setGenerated(null);
    }
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now()));
    const timer = window.setTimeout(() => tick((value) => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextExpiry, expiryTick, generated, current, workspaceQuery.isSuccess]);

  const subscriptionUnavailable =
    !!subscription.error || (!subscription.loading && !subscription.subscription);
  const managementUnavailable = workspaceQuery.isLoading || workspaceQuery.isError;
  const createBusy = busyAction === "create";
  const pending = !!busyAction;
  const canInvite = subscription.canEdit && !managementUnavailable && !pending;
  const requireEditableSubscription = () => {
    if (!mounted.current || managementUnavailable || pending) return false;
    if (subscription.loading) {
      toast.error("בודקים את מצב המנוי, נסו שוב בעוד רגע");
      return false;
    }
    if (subscriptionUnavailable) {
      toast.error("לא הצלחנו לאמת את המנוי. נסו לבדוק שוב.");
      return false;
    }
    if (!subscription.canEdit) {
      toast.error("הגישה לעריכה פגה. ניתן עדיין לבטל הזמנות או להסיר חברים קיימים.");
      return false;
    }
    return true;
  };

  const runAction = async (key: string, action: () => Promise<void>) => {
    if (pending || actionInFlight.current || managementUnavailable || !mounted.current) return;
    actionInFlight.current = true;
    setBusyAction(key);
    try {
      await action();
    } catch {
      if (mounted.current) toast.error("לא התקבל אישור. רעננו את הרשימה לפני ניסיון נוסף.");
    } finally {
      actionInFlight.current = false;
      if (mounted.current) setBusyAction(null);
    }
  };

  const verifyAndCopy = async (invite: GeneratedInvite) => {
    // A focus or interval read may have started before the mutation committed.
    const fresh = await refetch({ cancelRefetch: true });
    if (!mounted.current) return;
    if (!fresh.isSuccess) {
      // Keep the link in this component only. A successful retry must confirm it before display.
      setGenerated(invite);
      toast.error("לא הצלחנו לאמת את הקישור. לחצו על רענון כדי לבדוק שוב.");
      return;
    }
    if (!isCurrent(invite, fresh.data.invitations)) {
      setGenerated(null);
      toast.warning("הקישור כבר אינו פעיל.");
      return;
    }
    setGenerated(invite);
    try {
      await navigator.clipboard.writeText(invite.link);
      if (mounted.current) toast.success("הקישור הועתק");
    } catch {
      if (mounted.current) toast.warning("ההעתקה נכשלה. ניתן להעתיק את הקישור ידנית.");
    }
  };

  const issueInvite = async (invitationId?: string) => {
    if (!activeEventId || (!invitationId && !email.trim()) || !requireEditableSubscription())
      return;
    await runAction(invitationId ? "reissue" : "create", async () => {
      const { data, error: inviteError } = invitationId
        ? await supabase.rpc("reissue_event_invitation", { _invitation_id: invitationId })
        : await supabase.rpc("create_event_invitation", {
            _email: email.trim(),
            _event_id: activeEventId,
            _role: role,
          });
      if (!mounted.current) return;
      const result = data?.[0];
      if (inviteError || !result?.token || !result.invitation_id || !result.expires_at) {
        toast.error(
          inviteError?.message.includes("WORKSPACE_ALREADY_MEMBER")
            ? "המשתמש כבר חבר בסביבת העבודה. אפשר לשנות את התפקיד ברשימת החברים."
            : "יצירת קישור הזמנה נכשלה",
        );
        await reload();
        return;
      }
      if (!invitationId) setEmail("");
      await verifyAndCopy({
        id: result.invitation_id,
        expiresAt: result.expires_at,
        link: `${window.location.origin}/workspace/join/${result.token}`,
      });
    });
  };

  const generatedLink = current && !pending ? generated : null;
  const members = workspaceQuery.data?.members ?? [];
  const owner = workspaceQuery.data?.owner ?? null;

  const content = useMemo(() => {
    if (loading)
      return <State icon={<Loader2 className="animate-spin" />} title="טוען סביבת עבודה" />;
    if (error) {
      return (
        <State
          title="שגיאה בטעינת סביבת העבודה"
          action={<Button onClick={() => void refresh()}>נסה שוב</Button>}
        />
      );
    }
    if (!activeWorkspace) return <State title="אין סביבת עבודה להצגה" />;
    if (!allowed) return <State title="אין לך הרשאה לניהול השיתוף באירוע הזה" />;
    if (workspaceQuery.isError)
      return (
        <State
          title="לא הצלחנו לטעון את החברים וההזמנות."
          action={
            <Button disabled={pending || workspaceQuery.isFetching} onClick={() => void reload()}>
              רענון
            </Button>
          }
        />
      );
    return null;
  }, [
    activeWorkspace,
    allowed,
    error,
    loading,
    refresh,
    reload,
    pending,
    workspaceQuery.isError,
    workspaceQuery.isFetching,
  ]);

  return (
    <div className="min-h-screen bg-background" dir="rtl">
      <AppTopBar subscription={subscriptionUnavailable ? undefined : subscription} />
      <main className="mx-auto max-w-5xl px-4 py-8 md:px-6">
        {content ?? (
          <div className="space-y-6">
            <header className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="font-display text-3xl text-foreground">ניהול שיתוף</h1>
                <p className="text-sm text-muted-foreground">
                  {activeWorkspace?.event_name} · הזמנות והרשאות עבודה
                </p>
              </div>
              <Button
                variant="outline"
                disabled={pending || workspaceQuery.isFetching}
                onClick={() => void reload()}
              >
                <RefreshCw size={15} /> רענון
              </Button>
            </header>

            {subscriptionUnavailable ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gold/30 bg-gold/10 p-3 text-sm"
              >
                לא הצלחנו לאמת את המנוי. יצירת קישורים ושינוי תפקידים מושהים.
                <Button variant="outline" onClick={() => void subscription.refresh()}>
                  בדיקה חוזרת של המנוי
                </Button>
              </div>
            ) : (
              !subscription.loading &&
              subscription.isExpired && (
                <div
                  role="status"
                  className="rounded-xl border border-gold/30 bg-gold/10 p-3 text-sm text-foreground"
                >
                  הגישה לעריכה פגה. יצירת קישורים, חידוש קישורים ושינוי תפקידים חסומים. עדיין אפשר
                  לבטל הזמנה או להסיר חבר.
                </div>
              )
            )}

            <InvitationLinkNotice />
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void issueInvite();
              }}
              className="grid gap-3 rounded-2xl bg-card p-4 ring-1 ring-border sm:grid-cols-[1fr_180px_auto]"
            >
              <input
                required
                type="email"
                aria-label="דוא״ל להזמנה"
                disabled={createBusy}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="email@example.com"
                dir="ltr"
                className="min-h-11 rounded-xl border border-input bg-background px-3 text-sm"
              />
              <select
                aria-label="תפקיד בהזמנה"
                disabled={createBusy}
                value={role}
                onChange={(event) => setRole(event.target.value as WorkspaceRole)}
                className="min-h-11 rounded-xl border border-input bg-background px-3 text-sm"
              >
                {roles.map((nextRole) => (
                  <option key={nextRole} value={nextRole}>
                    {roleLabels[nextRole]}
                  </option>
                ))}
              </select>
              <Button disabled={!canInvite} type="submit">
                {createBusy ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <LinkIcon size={16} />
                )}
                צור קישור הזמנה
              </Button>
            </form>

            {generatedLink && (
              <div className="rounded-xl border border-border bg-card p-3 text-sm">
                <div className="mb-2 font-semibold">קישור הזמנה חדש</div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    readOnly
                    aria-label="קישור הזמנה חדש"
                    dir="ltr"
                    value={generatedLink.link}
                    className="min-h-10 flex-1 rounded-lg border border-input bg-background px-3 text-xs"
                  />
                  <Button
                    variant="outline"
                    onClick={() => void runAction("copy", () => verifyAndCopy(generatedLink))}
                  >
                    <Copy size={14} /> העתקה
                  </Button>
                </div>
              </div>
            )}

            <Section title="חברי Workspace">
              {workspaceQuery.isLoading ? (
                <Loader />
              ) : (
                <>
                  {owner && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold">
                          {owner.full_name ?? "בעל האירוע"}
                        </div>
                        <div className="truncate text-xs text-muted-foreground" dir="ltr">
                          {owner.email}
                        </div>
                      </div>
                      <span className="rounded-full bg-gold/15 px-3 py-1 text-xs font-semibold ring-1 ring-gold/35">
                        Owner
                      </span>
                    </div>
                  )}
                  {members.length === 0 && <Empty text="אין חברים משותפים עדיין." />}
                  {members.map((member) => (
                    <div
                      key={member.member_id}
                      className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 last:border-0"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold">
                          {member.full_name ?? "ללא שם"}
                        </div>
                        <div className="truncate text-xs text-muted-foreground" dir="ltr">
                          {member.email}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <select
                          aria-label={`תפקיד עבור ${member.email}`}
                          value={member.role}
                          onChange={async (event) => {
                            const nextRole = event.target.value as WorkspaceRole;
                            if (!requireEditableSubscription()) return;
                            await runAction(`role:${member.member_id}`, async () => {
                              const { data, error: updateError } = await supabase.rpc(
                                "update_event_member_role",
                                {
                                  _member_id: member.member_id,
                                  _role: nextRole,
                                },
                              );
                              if (!mounted.current) return;
                              if (updateError || data !== true) {
                                toast.error("עדכון התפקיד נכשל");
                                await reload();
                                return;
                              }
                              toast.success("התפקיד עודכן");
                              await reload();
                            });
                          }}
                          disabled={!canInvite}
                          className="min-h-9 rounded-lg border border-input bg-background px-2 text-xs"
                        >
                          {roles.map((nextRole) => (
                            <option key={nextRole} value={nextRole}>
                              {roleLabels[nextRole]}
                            </option>
                          ))}
                        </select>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={async () => {
                            if (!confirm("להסיר את המשתמש מסביבת העבודה?")) return;
                            await runAction(`remove:${member.member_id}`, async () => {
                              const { data, error: removeError } = await supabase.rpc(
                                "remove_event_member",
                                {
                                  _member_id: member.member_id,
                                },
                              );
                              if (!mounted.current) return;
                              if (removeError || data !== true) {
                                toast.error("הסרת המשתמש נכשלה");
                                await reload();
                                return;
                              }
                              toast.success("המשתמש הוסר");
                              await reload();
                            });
                          }}
                          aria-label={`הסרת חבר עבור ${member.email}`}
                          disabled={pending}
                        >
                          {busyAction === `remove:${member.member_id}` ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <Trash2 size={14} />
                          )}
                        </Button>
                      </div>
                    </div>
                  ))}
                </>
              )}
            </Section>

            <Section title="הזמנות פתוחות">
              {workspaceQuery.isLoading ? (
                <Loader />
              ) : invitations.length === 0 ? (
                <Empty text="אין הזמנות פתוחות." />
              ) : (
                invitations.map((invitation) => (
                  <div
                    key={invitation.invitation_id}
                    className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 last:border-0"
                  >
                    <div>
                      <div className="text-sm font-semibold" dir="ltr">
                        {invitation.email}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {roleLabels[invitation.role]} · תוקף עד{" "}
                        {new Date(invitation.expires_at).toLocaleDateString("he-IL")}
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void issueInvite(invitation.invitation_id)}
                        disabled={!canInvite}
                      >
                        <Copy size={14} /> קישור חדש
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          await runAction(`revoke:${invitation.invitation_id}`, async () => {
                            const { data, error: revokeError } = await supabase.rpc(
                              "revoke_event_invitation",
                              {
                                _invitation_id: invitation.invitation_id,
                              },
                            );
                            if (!mounted.current) return;
                            if (revokeError || data !== true) {
                              toast.error("ביטול ההזמנה נכשל");
                              await reload();
                              return;
                            }
                            if (generated?.id === invitation.invitation_id) setGenerated(null);
                            toast.success("ההזמנה בוטלה");
                            await reload();
                          });
                        }}
                        aria-label={`ביטול הזמנה עבור ${invitation.email}`}
                        disabled={pending}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </Section>
          </div>
        )}
      </main>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl bg-card p-4 ring-1 ring-border">
      <h2 className="font-display text-xl text-foreground">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function State({
  title,
  icon,
  action,
}: {
  title: string;
  icon?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl bg-card p-8 text-center ring-1 ring-border">
      {icon && <div className="mx-auto mb-3 flex justify-center text-rose">{icon}</div>}
      <h1 className="font-display text-2xl text-foreground">{title}</h1>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

function Loader() {
  return (
    <div className="flex min-h-24 items-center justify-center">
      <Loader2 className="size-5 animate-spin text-rose" />
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
      {text}
    </div>
  );
}
