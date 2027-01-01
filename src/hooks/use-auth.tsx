import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { workspaceSelectionKey } from "@/lib/workspace-selection";

export type Profile = {
  id: string;
  email: string;
  full_name: string | null;
  is_active: boolean;
  created_at: string;
};

type AuthState = {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  isAdmin: boolean;
  loading: boolean;
  isPasswordRecovery: boolean;
  signOutStatus: "idle" | "pending" | "failed";
  signOut: () => Promise<boolean>;
  refreshProfile: () => Promise<void>;
};

const AuthContext = createContext<AuthState | undefined>(undefined);

const ACCOUNT_CHECK_TIMEOUT_MS = 15_000;

// Keep the original login, invitation or recovery flow mounted but inert until
// we know which account may continue. Escape cannot dismiss verification.
function AccountCheck({
  failed,
  signOutStatus,
  retry,
  logout,
}: {
  failed: boolean;
  signOutStatus: AuthState["signOutStatus"];
  retry: () => void;
  logout: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      dir="rtl"
      aria-labelledby="account-check"
      onCancel={(e) => e.preventDefault()}
      className="m-auto w-[calc(100%-2rem)] max-w-sm space-y-4 rounded-xl border border-border bg-card p-6 text-center text-foreground backdrop:bg-background"
    >
      <h1 id="account-check" role={failed ? "alert" : "status"} className="text-lg font-semibold">
        {failed ? "לא הצלחנו לאמת את פרטי החשבון" : "בודקים את פרטי החשבון…"}
      </h1>
      {failed && (
        <>
          <p className="text-sm text-muted-foreground">
            אפשר לנסות שוב בלי להזין סיסמה או להתנתק ולבחור חשבון אחר.
          </p>
          {signOutStatus === "failed" && (
            <p role="alert" className="text-sm text-destructive">
              ההתנתקות נכשלה. בדקו את החיבור ונסו שוב.
            </p>
          )}
          <div className="flex flex-wrap justify-center gap-3">
            <button
              type="button"
              disabled={signOutStatus === "pending"}
              onClick={retry}
              className="min-h-11 rounded-lg bg-primary px-4 font-semibold text-primary-foreground disabled:opacity-60"
            >
              בדיקה חוזרת
            </button>
            <button
              type="button"
              disabled={signOutStatus === "pending"}
              onClick={logout}
              className="min-h-11 px-3 font-semibold underline"
            >
              {signOutStatus === "pending" ? "מתנתקים…" : "התנתק"}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [verification, setVerification] = useState<"checking" | "failed" | "ready">("checking");
  const [attempt, setAttempt] = useState(0);
  const loading = verification !== "ready";
  const [recoverySession, setRecoverySession] = useState<Session | null>(null);
  const [suspended, setSuspended] = useState(false);
  const [signOutStatus, setSignOutStatus] = useState<AuthState["signOutStatus"]>("idle");

  const activeSession = useRef<Session | null>(null);
  const profileRequest = useRef(0);
  const pendingSignOut = useRef<Session | null>(null);

  const endSession = useCallback(async (target: Session, suspension = false) => {
    if (target !== activeSession.current || pendingSignOut.current) return false;
    pendingSignOut.current = target;
    setSignOutStatus("pending");
    try {
      // Another tab can replace the stored credentials before we receive its auth event.
      const { data, error } = await supabase.auth.getSession();
      if (
        error ||
        target !== activeSession.current ||
        data.session?.access_token !== target.access_token
      )
        return false;
      const result = await supabase.auth.signOut();
      if (result.error || activeSession.current) return false;
      if (suspension) window.location.replace("/login?reason=suspended");
      return true;
    } catch {
      return false;
    } finally {
      // A confirmed logout or account change already cleared the pending operation.
      if (pendingSignOut.current === target) {
        pendingSignOut.current = null;
        if (activeSession.current?.user.id === target.user.id) setSignOutStatus("failed");
      }
    }
  }, []);

  const loadProfile = useCallback(
    async (target: Session) => {
      if (target !== activeSession.current) return;
      const request = ++profileRequest.current;
      const userId = target.user.id;
      const current = () => target === activeSession.current && request === profileRequest.current;
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), ACCOUNT_CHECK_TIMEOUT_MS);
      const [profileRead, roleRead] = await Promise.allSettled([
        supabase
          .from("profiles")
          .select("id,email,full_name,is_active,created_at")
          .eq("id", userId)
          .abortSignal(controller.signal)
          .maybeSingle()
          .then((result) => {
            // A suspended account can never continue, regardless of its role.
            if (!result.error && result.data?.id === userId && result.data.is_active === false)
              controller.abort();
            return result;
          }),
        supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", userId)
          .abortSignal(controller.signal)
          .then((result) => {
            // Remove admin access immediately. Granting access still needs both reads.
            if (current() && !result.error && !result.data.some(({ role }) => role === "admin"))
              setIsAdmin(false);
            return result;
          }),
      ]);
      window.clearTimeout(timer);
      if (!current()) return;
      const prof =
        profileRead.status === "fulfilled" && !profileRead.value.error
          ? profileRead.value.data
          : undefined;
      const roles =
        roleRead.status === "fulfilled" && !roleRead.value.error ? roleRead.value.data : undefined;

      if (prof?.id === userId && prof.is_active === false) {
        setProfile(null);
        setIsAdmin(false);
        setSuspended(true);
        await endSession(target, true);
        return;
      }

      // A successful empty read is definitive. Never substitute a default role.
      if (
        (prof !== undefined && (prof?.id !== userId || prof.is_active !== true)) ||
        (roles !== undefined && !roles?.some(({ role }) => role === "admin" || role === "user"))
      ) {
        setProfile(null);
        setIsAdmin(false);
        setVerification("failed");
        return;
      }
      if (!prof || !roles) {
        // On a transient background failure keep the verified same-account flow.
        setVerification((state) => (state === "ready" ? state : "failed"));
        return;
      }
      setProfile(prof);
      setIsAdmin(roles.some(({ role }) => role === "admin"));
      setVerification("ready");
    },
    [endSession],
  );

  useEffect(() => {
    // The reset route is lazy-loaded. Capture the implicit callback here, before
    // Supabase clears the hash. Recovery events can also arrive from another tab.
    let callbackToken =
      window.location.pathname === "/reset-password"
        ? new URLSearchParams(window.location.hash.slice(1)).get("access_token")
        : null;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (
        event === "PASSWORD_RECOVERY" &&
        callbackToken &&
        newSession?.access_token === callbackToken
      ) {
        setRecoverySession(newSession);
        callbackToken = null;
      } else {
        setRecoverySession((previous) =>
          event !== "USER_UPDATED" && previous?.access_token === newSession?.access_token
            ? previous
            : null,
        );
      }
      if (callbackToken !== newSession?.access_token) callbackToken = null;
      // A restored session can emit SIGNED_IN before INITIAL_SESSION.
      const previous = activeSession.current;
      if (
        event === "INITIAL_SESSION" &&
        previous &&
        previous.access_token === newSession?.access_token
      )
        return;
      activeSession.current = newSession;
      if (!newSession || previous?.user.id !== newSession.user.id) {
        if (previous) {
          try {
            localStorage.removeItem(workspaceSelectionKey(previous.user.id));
          } catch {
            // Unavailable preference storage must not interrupt an auth transition.
          }
        }
        pendingSignOut.current = null;
        setSignOutStatus("idle");
        setSuspended(false);
        setProfile(null);
        setIsAdmin(false);
        setVerification(newSession ? "checking" : "ready");
      }
      setSession(newSession);
    });

    return () => {
      activeSession.current = null;
      subscription.unsubscribe();
    };
  }, []);

  // Keep database requests outside the synchronous Auth callback.
  useEffect(() => {
    if (session && !suspended) void loadProfile(session);
  }, [session, suspended, loadProfile, attempt]);

  const verified = loading ? null : session;
  // Supabase checks a restored session when a tab becomes visible. An already
  // visible tab can lose its role or be suspended without any auth event.
  useEffect(() => {
    if (!verified || suspended || signOutStatus === "pending") return;
    let checking = false;
    const interval = window.setInterval(async () => {
      if (checking || document.visibilityState !== "visible" || pendingSignOut.current) return;
      checking = true;
      try {
        await loadProfile(verified);
      } finally {
        checking = false;
      }
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [verified, suspended, signOutStatus, loadProfile]);

  const value = useMemo<AuthState>(
    () => ({
      session: verified,
      user: verified?.user ?? null,
      profile,
      isAdmin,
      loading,
      isPasswordRecovery: !!verified && recoverySession?.access_token === verified.access_token,
      signOutStatus,
      signOut: async () => !!verified && endSession(verified),
      refreshProfile: async () => {
        if (verified) await loadProfile(verified);
      },
    }),
    [verified, profile, isAdmin, loading, recoverySession, loadProfile, signOutStatus, endSession],
  );

  if (suspended && session) {
    return (
      <main dir="rtl" className="flex min-h-screen items-center justify-center bg-background px-4">
        <div className="max-w-sm space-y-3 rounded-xl border border-border bg-card p-6 text-center">
          <h1 className="text-xl font-semibold">החשבון שלך הושהה</h1>
          {signOutStatus === "failed" ? (
            <>
              <p role="alert" className="text-sm text-destructive">
                ההתנתקות נכשלה. בדקו את החיבור ונסו להתנתק שוב.
              </p>
              <button
                type="button"
                className="min-h-11 px-3 font-semibold underline"
                onClick={() => void endSession(session, true)}
              >
                נסו להתנתק שוב
              </button>
            </>
          ) : (
            <p role="status">מתנתקים מהחשבון…</p>
          )}
        </div>
      </main>
    );
  }

  return (
    <AuthContext.Provider value={value}>
      {children}
      {session && loading && (
        <AccountCheck
          failed={verification === "failed"}
          signOutStatus={signOutStatus}
          retry={() => {
            setVerification("checking");
            setAttempt((previous) => previous + 1);
          }}
          logout={() => void endSession(session)}
        />
      )}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
