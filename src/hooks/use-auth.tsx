import {
  createContext,
  useContext,
  useEffect,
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

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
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
      const current = () => target === activeSession.current && request === profileRequest.current;
      const userId = target.user.id;
      try {
        const [{ data: prof }, { data: roles }] = await Promise.all([
          supabase
            .from("profiles")
            .select("id,email,full_name,is_active,created_at")
            .eq("id", userId)
            .maybeSingle(),
          supabase.from("user_roles").select("role").eq("user_id", userId),
        ]);
        if (!current()) return;

        if (prof && !prof.is_active) {
          setProfile(null);
          setIsAdmin(false);
          setSuspended(true);
          await endSession(target, true);
          return;
        }

        setProfile(prof);
        setIsAdmin(!!prof && !!roles?.some((role) => role.role === "admin"));
      } catch {
        if (!current()) return;
        setProfile(null);
        setIsAdmin(false);
      } finally {
        if (current()) setLoading(false);
      }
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
        setLoading(!!newSession);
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
  }, [session, suspended, loadProfile]);

  const value = useMemo<AuthState>(
    () => ({
      session,
      user: session?.user ?? null,
      profile,
      isAdmin,
      loading,
      isPasswordRecovery: !!session && recoverySession?.access_token === session.access_token,
      signOutStatus,
      signOut: async () => !!session && endSession(session),
      refreshProfile: async () => {
        if (session) await loadProfile(session);
      },
    }),
    [session, profile, isAdmin, loading, recoverySession, loadProfile, signOutStatus, endSession],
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

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
