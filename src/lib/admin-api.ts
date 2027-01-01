// Client-side wrapper that invokes the `admin-actions` Edge Function.
// Same signatures as the old server functions to minimize call-site changes.
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { newSecureUuid } from "@/lib/secure-uuid";

type FunctionError = {
  message?: string;
  context?: { json?: () => Promise<unknown> };
};

async function call<T>(
  action: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke("admin-actions", {
    body: { action, payload: payload ?? {} },
    signal,
  });
  if (error) {
    // FunctionsHttpError includes { context: Response } — try to extract server message.
    const functionError = error as FunctionError;
    let msg = functionError.message ?? "שגיאה";
    try {
      const ctx = functionError.context;
      if (ctx && typeof ctx.json === "function") {
        const body = (await ctx.json()) as { error?: unknown };
        if (typeof body.error === "string") msg = body.error;
      }
    } catch {
      /* noop */
    }
    throw new Error(msg);
  }
  if (data && typeof data === "object" && "error" in data) {
    const serverError = (data as { error?: unknown }).error;
    throw new Error(typeof serverError === "string" && serverError ? serverError : "שגיאה");
  }
  return data as T;
}

export type AdminUser = {
  id: string;
  email: string;
  full_name: string | null;
  is_active: boolean;
  created_at: string;
  last_login: string | null;
  roles: string[];
  isAdmin: boolean;
};

export const adminListUsers = (signal: AbortSignal) =>
  call<AdminUser[]>("list_users", undefined, signal);

export type SubscriptionAction =
  "grant_premium" | "extend_premium" | "reset_trial" | "revoke_premium";

export async function adminChangeSubscription(
  actorId: string,
  eventId: string,
  action: SubscriptionAction,
  options: { months?: number; customExpires?: string },
  lifetime: AbortSignal,
): Promise<"confirmed" | "rejected" | "unknown"> {
  // Extending twice adds another six months. Only read the audit on a lost response.
  const note = "עודכן מפאנל האדמין · " + newSecureUuid();
  const result = await withRequestDeadline(
    (signal) =>
      supabase
        .rpc("admin_set_subscription", {
          _event_id: eventId,
          _action: action,
          _months: options.months,
          _custom_expires: options.customExpires,
          _note: note,
        })
        .abortSignal(signal),
    lifetime,
  ).catch(() => null);
  if (result?.data?.event_id === eventId && result.data.id) return "confirmed";
  if (result?.error?.code === "P0001" || result?.error?.code === "42501") return "rejected";

  const audit = await withRequestDeadline(
    (signal) =>
      supabase
        .from("subscription_events")
        .select("id")
        .eq("event_id", eventId)
        .eq("actor_id", actorId)
        .eq("action", action)
        .eq("details->>note", note)
        .abortSignal(signal)
        .maybeSingle(),
    lifetime,
  ).catch(() => null);
  return audit?.data?.id ? "confirmed" : "unknown";
}
export const adminCreateUser = (data: { email: string; password: string; fullName: string }) =>
  call<{ id: string; email: string }>("create_user", data);
export const adminInviteUser = (data: { email: string }) => call<{ ok: true }>("invite_user", data);
export const adminToggleActive = (data: { userId: string; isActive: boolean }) =>
  call<{ ok: true }>("toggle_active", data);
export const adminResetPassword = (data: { email: string; redirectTo: string }) =>
  call<{ ok: true }>("reset_password", data);
export const adminDeleteUser = (data: { userId: string }) =>
  call<{
    ok: true;
    documentCleanup?: { cleaned: number; failed: number; hasMore: boolean };
    documentCleanupPending?: boolean;
  }>("delete_user", data);
export const adminCleanupDocumentBlobs = () =>
  call<{ ok: true; documentCleanup: { cleaned: number; failed: number; hasMore: boolean } }>(
    "cleanup_document_blobs",
  );
export const adminGetUserEventId = (data: { userId: string }) =>
  call<{ id: string; event_name: string } | null>("get_user_event", data);
export const adminUpdateUser = (data: {
  userId: string;
  fullName?: string;
  email?: string;
  password?: string;
}) => call<{ ok: true }>("update_user", data);
