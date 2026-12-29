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
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
};

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [recoverySession, setRecoverySession] = useState<Session | null>(null);

  const activeSession = useRef<Session | null>(null);
  const profileRequest = useRef(0);

  const loadProfile = useCallback(async (target: Session) => {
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
        // Storage can already belong to a different tab's new sign-in.
        const { data } = await supabase.auth.getSession();
        if (!current() || data.session?.access_token !== target.access_token) return;
        await supabase.auth.signOut();
        if (!activeSession.current || current()) window.location.assign("/login?reason=suspended");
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
  }, []);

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
    if (session) void loadProfile(session);
  }, [session, loadProfile]);

  const value = useMemo<AuthState>(
    () => ({
      session,
      user: session?.user ?? null,
      profile,
      isAdmin,
      loading,
      isPasswordRecovery: !!session && recoverySession?.access_token === session.access_token,
      signOut: async () => {
        await supabase.auth.signOut();
      },
      refreshProfile: async () => {
        if (session) await loadProfile(session);
      },
    }),
    [session, profile, isAdmin, loading, recoverySession, loadProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
