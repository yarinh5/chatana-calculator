import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { redirectParam, safeInviteRedirect } from "@/lib/safe-redirect";
import { AuthShell } from "./AuthShell";

// Supabase shares its per-address window between sign-up and confirmation resend.
const WAIT_MS = 60_000;

type Props = {
  email: string;
  invite: string | null;
  returnPage: string | null;
  justRegistered?: boolean;
  onBack?: () => void;
};

export function EmailConfirmation({ email, invite, returnPage, justRegistered, onBack }: Props) {
  const { session } = useAuth();
  const pending = useRef(false);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState(false);
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(() => (justRegistered ? Date.now() + WAIT_MS : 0));
  const [now, setNow] = useState(Date.now);
  const seconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const canRetry = seconds === 0;
  const path = safeInviteRedirect(invite);

  useEffect(() => {
    if (canRetry || session) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [canRetry, session]);

  function waitBeforeRetry() {
    const time = Date.now();
    setNow(time);
    setRetryAt(time + WAIT_MS);
  }

  async function resend() {
    if (session || pending.current || !canRetry) return;
    pending.current = true;
    setSending(true);
    setReceipt(false);
    setError("");
    try {
      const result = await supabase.auth.resend({
        type: "signup",
        email,
        options: { emailRedirectTo: window.location.origin + (path ?? "/dashboard") },
      });
      if (result.error) {
        if (result.error.status === 429) {
          waitBeforeRetry();
          setError("התקבלו בקשות רבות. המתינו כמה דקות ונסו שוב.");
        } else {
          setError("לא הצלחנו לשלוח מייל אימות. נסו שוב.");
        }
        return;
      }
      waitBeforeRetry();
      setReceipt(true);
    } catch {
      setError("לא הצלחנו לאשר את הבקשה. בדקו את החיבור ונסו שוב.");
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  // Only the tab opened from the confirmation email should redeem an invitation.
  if (session) {
    const verified =
      session.user.email?.toLowerCase() === email.toLowerCase() &&
      !!session.user.email_confirmed_at;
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
          to={verified && returnPage ? returnPage : "/dashboard"}
          className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-border px-4 text-sm font-semibold hover:bg-secondary"
        >
          מעבר לחשבון המחובר
        </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="בדקו את המייל"
      subtitle={
        path
          ? "פתחו את קישור האימות במייל כדי להמשיך להזמנה."
          : "פתחו את קישור האימות במייל כדי להשלים את ההרשמה."
      }
    >
      <div className="space-y-3 text-center text-sm">
        <p className="font-medium">
          <bdi dir="ltr" className="wrap-anywhere">
            {email}
          </bdi>
        </p>
        <p className="text-muted-foreground">אם לא מצאתם את המייל, בדקו גם בתיקיית הספאם.</p>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {receipt && (
          <p role="status" className="text-success">
            הבקשה התקבלה. בדקו את המייל ואת תיקיית הספאם.
          </p>
        )}
        <button
          type="button"
          disabled={sending || !canRetry}
          onClick={resend}
          className="min-h-11 w-full rounded-lg bg-rose px-4 py-2.5 font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-60"
        >
          {sending ? "שולחים…" : "שלחו שוב את מייל האימות"}
        </button>
        {!canRetry && (
          <p className="text-xs text-muted-foreground tabular-nums">
            אפשר לבקש קישור נוסף בעוד {seconds} שניות
          </p>
        )}
        <Link
          to={`/login${redirectParam(path)}`}
          state={returnPage}
          onClick={onBack}
          className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-border px-4 text-sm font-semibold hover:bg-secondary"
        >
          חזרה להתחברות
        </Link>
      </div>
    </AuthShell>
  );
}
