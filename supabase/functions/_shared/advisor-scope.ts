import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../../src/integrations/supabase/types.ts";
import type { AdvisorQuestionIntent } from "../../../src/lib/ai-advisor.ts";
import { israelToday } from "../../../src/lib/dashboard-overview.ts";

export type AdvisorScope = {
  client: SupabaseClient<Database>;
  eventId: string;
  today: string;
  weddingDate: string | null;
  can: (capability: Database["public"]["Enums"]["workspace_capability"]) => boolean;
  canViewPayments: boolean;
};

export async function readAdvisorScope(
  client: SupabaseClient<Database>,
  eventId: string,
  intent: AdvisorQuestionIntent,
  basis?: "manual" | "list",
): Promise<(AdvisorScope & { snapshot: string }) | null> {
  const { data: access, error } = await client
    .rpc("list_my_workspace_access")
    .select("event_id,effective_capabilities,wedding_date")
    .eq("event_id", eventId)
    .maybeSingle();
  if (error || !access || access.event_id !== eventId) return null;
  const can: AdvisorScope["can"] = (capability) =>
    access.effective_capabilities.includes(capability);
  if (
    !can("event_view") ||
    !can("budget_view") ||
    !can("expenses_view") ||
    (basis === "list" && !can("guests_view")) ||
    (intent.kind === "vendor_review" && !can("vendors_view"))
  )
    return null;
  const { data: subscription, error: planError } = await client
    .from("subscriptions")
    .select("plan")
    .eq("event_id", eventId)
    .maybeSingle();
  if (planError || !subscription) return null;
  const canViewPayments = can("payments_view") && subscription.plan === "premium";
  if (intent.kind === "payment_risks" && !canViewPayments) return null;
  const today = israelToday();
  const weddingDate = access.wedding_date ?? null;
  return {
    client,
    eventId,
    today,
    weddingDate,
    can,
    canViewPayments,
    snapshot: JSON.stringify([
      today,
      weddingDate,
      subscription.plan,
      [...access.effective_capabilities].sort(),
    ]),
  };
}
