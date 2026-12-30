import { useRef, useState } from "react";
import { Link, useLocation, useOutletContext } from "react-router-dom";
import { useAuth } from "@/hooks/use-auth";
import { redirectParam, safeReturnPage } from "@/lib/safe-redirect";
import { supabase } from "@/integrations/supabase/client";
import { AuthShell } from "@/components/auth/AuthShell";

export default function ForgotPassword() {
  const { session, loading } = useAuth();
  const { invite } = useOutletContext<{ invite: string | null }>();
  const returnPage = safeReturnPage(useLocation().state);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(false);
  const otherAccount =
    !!invite &&
    !!session &&
    (!sentTo || session.user.email?.toLowerCase() !== sentTo.toLowerCase());
  const resume = invite && !loading && session && sentTo && !otherAccount ? invite : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending.current || sentTo) return;
    const address = email.trim();
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await supabase.auth.resetPasswordForEmail(address, {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (result.error) {
        setError(
          result.error.status === 429
            ? "התקבלו בקשות רבות. המתינו כמה דקות ונסו שוב."
            : "לא הצלחנו לשלוח קישור לאיפוס. נסו שוב.",
        );
        return;
      }
      setSentTo(address);
    } catch {
      setError("לא הצלחנו לאשר את השליחה. בדקו את החיבור ונסו שוב.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title={sentTo ? "בדקו את המייל" : "שכחתם את הסיסמה?"}
      subtitle={sentTo ? undefined : "הזינו את כתובת המייל של החשבון כדי לקבל קישור לאיפוס."}
    >
      {sentTo ? (
        <p role="status" className="text-center text-sm text-muted-foreground">
          אם יש חשבון עם הכתובת{" "}
          <bdi dir="ltr" className="font-medium wrap-anywhere">
            {sentTo}
          </bdi>
          , נשלח אליה קישור לאיפוס הסיסמה. בדקו גם בתיקיית הספאם.
        </p>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label
              htmlFor="recovery-email"
              className="mb-1.5 block text-xs font-medium text-muted-foreground"
            >
              כתובת מייל
            </label>
            <input
              id="recovery-email"
              type="email"
              autoComplete="email"
              required
              disabled={busy}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              dir="ltr"
              className="w-full min-h-11 rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="w-full min-h-11 rounded-lg bg-rose px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-50"
          >
            {busy ? "שולח…" : "שליחת קישור לאיפוס"}
          </button>
        </form>
      )}
      {invite && sentTo && (
        <p className="mt-4 rounded-xl bg-secondary p-3 text-sm">
          {otherAccount
            ? "הדפדפן מחובר לחשבון אחר. פתחו מחדש את ההזמנה בחשבון שאליו נשלחה."
            : "לאחר עדכון הסיסמה חזרו ללשונית הזו להמשך ההצטרפות. אם סגרתם או רעננתם אותה, פתחו שוב את ההזמנה המקורית."}
        </p>
      )}
      {!busy && !loading && (
        <div className="mt-4 text-center text-sm">
          {invite && sentTo && !session ? (
            // Opening the recovery email signs in all tabs. A login redirect here
            // would redeem the invitation before the user updates the password.
            <a
              href="/login"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center text-muted-foreground hover:text-rose"
            >
              התחברות בלשונית חדשה
            </a>
          ) : (
            <Link
              to={resume ?? (otherAccount ? "/dashboard" : `/login${redirectParam(invite)}`)}
              state={returnPage}
              replace={!!invite}
              className="inline-flex min-h-11 items-center text-muted-foreground hover:text-rose"
            >
              {resume ? "המשך להזמנה" : otherAccount ? "מעבר לחשבון המחובר" : "חזרה להתחברות"}
            </Link>
          )}
        </div>
      )}
    </AuthShell>
  );
}
