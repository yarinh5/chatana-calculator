import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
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

  const loadProfile = async (userId: string) => {
    const [{ data: prof }, { data: roles }] = await Promise.all([
      supabase
        .from("profiles")
        .select("id,email,full_name,is_active,created_at")
        .eq("id", userId)
        .maybeSingle(),
      supabase.from("user_roles").select("role").eq("user_id", userId),
    ]);
    setProfile((prof as Profile | null) ?? null);
    setIsAdmin(!!roles?.some((r) => r.role === "admin"));

    // If suspended, sign out immediately
    if (prof && !prof.is_active) {
      await supabase.auth.signOut();
      if (typeof window !== "undefined") {
        window.location.assign("/login?reason=suspended");
      }
    }
  };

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
      setSession(newSession);
      if (newSession?.user) {
        // defer to avoid deadlock
        setTimeout(() => loadProfile(newSession.user.id), 0);
      } else {
        setProfile(null);
        setIsAdmin(false);
      }
    });

    // 2) then check existing session
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      if (data.session?.user) {
        loadProfile(data.session.user.id).finally(() => setLoading(false));
      } else {
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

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
        if (session?.user) await loadProfile(session.user.id);
      },
    }),
    [session, profile, isAdmin, loading, recoverySession],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
