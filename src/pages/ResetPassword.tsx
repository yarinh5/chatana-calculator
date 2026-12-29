import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { AuthShell } from "@/components/auth/AuthShell";
import { useAuth } from "@/hooks/use-auth";

export default function ResetPassword() {
  const navigate = useNavigate();
  const { session, isPasswordRecovery, loading } = useAuth();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending.current || !session || !isPasswordRecovery || invalid) return;
    if (password !== confirm) {
      setError("הסיסמאות אינן תואמות");
      return;
    }
    if (password.length < 6) {
      setError("הסיסמה צריכה להכיל לפחות 6 תווים");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      // Recheck shared storage even if a tab switch hasn't been broadcast yet.
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || data.session?.access_token !== session.access_token) {
        setInvalid(true);
        return;
      }
      const result = await supabase.auth.updateUser({ password });
      if (result.error) {
        const { code, status } = result.error;
        if (status === 401 || status === 403 || code === "session_not_found") setInvalid(true);
        else if (code === "same_password") setError("בחרו סיסמה שונה מהסיסמה הנוכחית");
        else if (code === "weak_password") setError("בחרו סיסמה חזקה יותר ונסו שוב");
        else setError("לא הצלחנו לעדכן את הסיסמה. נסו שוב.");
        return;
      }
      if (result.data.user.id !== session.user.id) {
        setInvalid(true);
        return;
      }
      toast.success("הסיסמה עודכנה");
      navigate("/dashboard", { replace: true });
    } catch {
      setError("לא הצלחנו לאשר את העדכון. בדקו את החיבור ונסו שוב.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (loading)
    return (
      <AuthShell title="איפוס סיסמה">
        <p role="status" className="text-center text-sm">
          בודקים את הקישור…
        </p>
      </AuthShell>
    );

  if (invalid || !session || (!isPasswordRecovery && !busy)) {
    return (
      <AuthShell
        title="קישור האיפוס אינו תקף"
        subtitle="פתחו את הקישור האחרון שקיבלתם במייל או בקשו קישור חדש."
      >
        <Link
          to="/forgot-password"
          replace
          className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-rose px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-deep"
        >
          בקשת קישור חדש
        </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="איפוס סיסמה" subtitle="בחרו סיסמה חדשה לחשבון">
      <p dir="ltr" className="mb-4 text-center text-sm font-medium wrap-anywhere">
        {session.user.email}
      </p>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label
            htmlFor="reset-password"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            סיסמה חדשה
          </label>
          <input
            type="password"
            id="reset-password"
            autoComplete="new-password"
            required
            disabled={busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            dir="ltr"
            className="w-full min-h-11 rounded-lg border border-input bg-background px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep"
          />
        </div>
        <div>
          <label
            htmlFor="reset-confirm"
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            אישור הסיסמה החדשה
          </label>
          <input
            type="password"
            id="reset-confirm"
            autoComplete="new-password"
            required
            disabled={busy}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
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
          {busy ? "שומר…" : "עדכון סיסמה"}
        </button>
      </form>
    </AuthShell>
  );
}
