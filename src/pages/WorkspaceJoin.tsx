import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspace } from "@/hooks/useWorkspace";

function inviteErrorMessage(message?: string) {
  const text = message ?? "";
  if (/expired/i.test(text)) return "קישור ההזמנה פג.";
  if (/revoked/i.test(text)) return "ההזמנה בוטלה.";
  if (/already|accepted|used/i.test(text)) return "ההזמנה כבר נוצלה.";
  if (/email|mismatch/i.test(text)) return "כתובת המייל אינה תואמת להזמנה.";
  if (/inactive|suspended/i.test(text)) return "החשבון אינו פעיל.";
  if (/token|invalid|not found/i.test(text)) return "קישור ההזמנה לא תקין.";
  if (/network|fetch|timeout/i.test(text)) return "שגיאת תקשורת. נסו שוב.";
  return "לא ניתן לקבל את ההזמנה.";
}

type Step = { kind: "accept" } | { kind: "verify" } | { kind: "refresh"; eventId: string };
type Result = {
  status: "loading" | "error" | "success";
  message: string;
  retry?: Step;
};

export default function WorkspaceJoin() {
  const { token } = useParams<{ token: string }>();
  const { session, loading } = useAuth();
  if (!token) return <JoinStatus status="error" message="קישור ההזמנה חסר או לא תקין." />;
  if (loading) return <JoinStatus status="loading" message="מקבלים את ההזמנה..." />;
  if (!session)
    return <Navigate to={`/login?redirect=/workspace/join/${encodeURIComponent(token)}`} replace />;
  return <JoinRequest key={`${session.user.id}:${token}`} token={token} />;
}

function JoinRequest({ token }: { token: string }) {
  const { refreshAndSelectWorkspace } = useWorkspace();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>({ kind: "accept" });
  const [result, setResult] = useState<Result>({
    status: "loading",
    message: "מחברים אותך לסביבת העבודה...",
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let redirect: number | undefined;

    function recover() {
      if (step.kind === "accept") {
        // A lost response can follow a committed write. Check the exact receipt before retrying.
        setStep({ kind: "verify" });
        return;
      }
      setResult({
        status: "error",
        message:
          step.kind === "refresh"
            ? "ההזמנה התקבלה, אבל עדיין לא הצלחנו לטעון את סביבת העבודה החדשה."
            : "לא הצלחנו לבדוק אם ההזמנה התקבלה. בדקו את החיבור ונסו שוב.",
        retry: { ...step },
      });
    }

    const deadline = window.setTimeout(() => {
      controller.abort();
      recover();
    }, 15_000);

    async function run() {
      try {
        if (step.kind === "accept") {
          const { data, error, status } = await supabase
            .rpc("accept_event_invitation", { _token: token })
            .abortSignal(signal);
          if (signal.aborted) return;
          if (error && status >= 400 && status < 500 && status !== 408) {
            setResult({ status: "error", message: inviteErrorMessage(error.message) });
            return;
          }
          const eventId = data?.[0]?.event_id;
          setStep(eventId ? { kind: "refresh", eventId } : { kind: "verify" });
          return;
        }
        if (step.kind === "verify") {
          setResult({ status: "loading", message: "בודקים אם ההזמנה התקבלה..." });
          const { data, error } = await supabase
            .rpc("get_my_invitation_acceptance", { _token: token })
            .abortSignal(signal);
          if (signal.aborted) return;
          if (error || !data) throw Error("Receipt unavailable");
          const eventId = data[0]?.event_id;
          if (!eventId) {
            setResult({
              status: "error",
              message: "לא נמצא אישור לקבלת ההזמנה בחשבון הזה. אפשר לנסות לקבל אותה שוב.",
              retry: { kind: "accept" },
            });
            return;
          }
          setStep({ kind: "refresh", eventId });
          return;
        }
        setResult({ status: "loading", message: "מרעננים את סביבת העבודה..." });
        const selected = await refreshAndSelectWorkspace(step.eventId, signal);
        if (signal.aborted) return;
        if (!selected) throw Error("Workspace unavailable");
        setResult({ status: "success", message: "ההזמנה התקבלה בהצלחה." });
        redirect = window.setTimeout(() => navigate("/dashboard", { replace: true }), 900);
      } catch {
        if (!signal.aborted) recover();
      } finally {
        window.clearTimeout(deadline);
      }
    }

    // Strict Mode cleans up the initial effect before the single-use request starts.
    const start = window.setTimeout(() => void run(), 0);
    return () => {
      window.clearTimeout(start);
      window.clearTimeout(deadline);
      window.clearTimeout(redirect);
      controller.abort();
    };
  }, [navigate, refreshAndSelectWorkspace, step, token]);

  function retry() {
    if (!result.retry) return;
    setStep(result.retry);
    setResult({ status: "loading", message: "בודקים את ההזמנה..." });
  }
  return <JoinStatus {...result} onRetry={retry} />;
}

function JoinStatus({ status, message, retry, onRetry }: Result & { onRetry?: () => void }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4" dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-8 text-center shadow-sm ring-1 ring-border">
        {status === "loading" && <Loader2 className="mx-auto size-8 animate-spin text-rose" />}
        {status === "success" && <CheckCircle2 className="mx-auto size-9 text-success" />}
        {status === "error" && <XCircle className="mx-auto size-9 text-destructive" />}
        <h1 className="mt-4 font-display text-2xl text-foreground">הזמנת Workspace</h1>
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {message}
        </p>
        {status === "error" && (
          <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-center">
            {retry && (
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex min-h-10 items-center justify-center rounded-xl bg-rose px-4 text-sm font-semibold text-white hover:bg-rose/90"
              >
                נסו שוב
              </button>
            )}
            <Link
              to="/dashboard"
              className="inline-flex min-h-10 items-center justify-center rounded-xl border border-border px-4 text-sm font-semibold text-foreground hover:bg-secondary"
            >
              חזרה למערכת
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
