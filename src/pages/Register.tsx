import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { AuthShell } from "@/components/auth/AuthShell";
import { GoogleButton, AuthDivider } from "@/components/auth/GoogleButton";
import { GOOGLE_OAUTH_ENABLED } from "@/lib/auth-features";
import { redirectParam, safeInviteRedirect, safeReturnPage } from "@/lib/safe-redirect";

export default function Register() {
  const navigate = useNavigate();
  const { session, loading } = useAuth();
  const [params] = useSearchParams();
  const safeRedirect = safeInviteRedirect(params.get("redirect"));
  const returnPage = safeReturnPage(useLocation().state);
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);

  const [confirmation, setConfirmation] = useState<{ email: string; invite: string | null } | null>(
    null,
  );

  useEffect(() => {
    // A sign-in broadcast from the email tab must not redeem the same invitation here.
    if (loading || busy || !session || confirmation) return;
    navigate(safeRedirect ?? returnPage ?? "/dashboard", { replace: true });
  }, [session, loading, busy, confirmation, navigate, safeRedirect, returnPage]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      toast.error("הסיסמאות אינן תואמות");
      return;
    }
    if (password.length < 6) {
      toast.error("הסיסמא חייבת לפחות 6 תווים");
      return;
    }
    setBusy(true);
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName },
        emailRedirectTo: `${window.location.origin}${safeRedirect ?? "/dashboard"}`,
      },
    });
    setBusy(false);
    if (error) {
      toast.error(error.message || "ההרשמה נכשלה");
      return;
    }
    if (data.session) {
      toast.success("נרשמת בהצלחה");
      return;
    }
    setConfirmation({ email: email.trim().toLowerCase(), invite: safeRedirect });
    // Reloading this tab while waiting for mail must not re-arm the redirect.
    if (safeRedirect) navigate("/register", { replace: true });
    setPassword("");
    setConfirm("");
  }

  if (confirmation && session) {
    const verified =
      session.user.email?.toLowerCase() === confirmation.email && !!session.user.email_confirmed_at;
    return (
      <AuthShell
        title={verified ? "כתובת המייל אומתה" : "הדפדפן מחובר לחשבון אחר"}
        subtitle={
          verified
            ? "המשיכו בלשונית שבה פתחתם את קישור האימות. אפשר לסגור את הלשונית הזו."
            : "כדי להשלים את ההרשמה, פתחו את קישור האימות בדפדפן שבו אין חשבון מחובר."
        }
      >
        <Link
          to="/dashboard"
          className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-border px-4 text-sm font-semibold hover:bg-secondary"
        >
          מעבר לחשבון המחובר
        </Link>
      </AuthShell>
    );
  }

  if (confirmation) {
    return (
      <AuthShell
        title="בדקו את המייל"
        subtitle={
          confirmation.invite
            ? "פתחו את קישור האימות במייל כדי להמשיך להזמנה."
            : "פתחו את קישור האימות במייל כדי להשלים את ההרשמה."
        }
      >
        <div className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
          אם לא מצאתם את המייל, בדקו גם בתיקיית הספאם.
        </div>
        <Link
          to={`/login${redirectParam(confirmation.invite)}`}
          state={returnPage}
          className="mt-5 inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-rose px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-deep"
        >
          חזרה להתחברות
        </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="הרשמה" subtitle="צרו חשבון חדש בחינם">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label
            htmlFor="register-name"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            שם מלא
          </label>
          <input
            id="register-name"
            autoComplete="name"
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep focus:border-rose focus:ring-2 focus:ring-rose/20"
          />
        </div>
        <div>
          <label
            htmlFor="register-email"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            מייל
          </label>
          <input
            id="register-email"
            autoComplete="email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep focus:border-rose focus:ring-2 focus:ring-rose/20"
          />
        </div>
        <div>
          <label
            htmlFor="register-password"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            סיסמא
          </label>
          <input
            id="register-password"
            autoComplete="new-password"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep focus:border-rose focus:ring-2 focus:ring-rose/20"
          />
        </div>
        <div>
          <label
            htmlFor="register-confirm"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            אישור סיסמא
          </label>
          <input
            id="register-confirm"
            autoComplete="new-password"
            type="password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep focus:border-rose focus:ring-2 focus:ring-rose/20"
          />
        </div>
        <button
          type="submit"
          disabled={busy}
          className="w-full min-h-11 rounded-lg bg-rose px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-50"
        >
          {busy ? "יוצר חשבון…" : "צור חשבון"}
        </button>
      </form>
      {GOOGLE_OAUTH_ENABLED && (
        <>
          <AuthDivider />
          <GoogleButton label="הירשם עם Google" redirectTo={safeRedirect ?? undefined} />
        </>
      )}
      <div className="mt-5 text-center text-xs text-muted-foreground">
        כבר רשום?{" "}
        <Link
          to={`/login${redirectParam(safeRedirect)}`}
          state={returnPage}
          className="text-rose hover:underline"
        >
          התחבר
        </Link>
      </div>
    </AuthShell>
  );
}
