import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../../src/integrations/supabase/types.ts";
import {
  ADVISOR_QUESTIONS,
  buildAdvisorRequest,
  isAdvisorIntent,
  requestAdvisorAdvice,
  validateAdvisorRequest,
  type AdvisorProvider,
  type AdvisorQuestionIntent,
} from "../../../src/lib/ai-advisor.ts";
import {
  exactRecord,
  positiveCount,
  validReviewId as uuid,
} from "../../../src/lib/campaign-review.ts";
import { loadAdvisorFinance } from "./advisor-finance.ts";
import { loadAdvisorHealth } from "./advisor-health.ts";
import { readAdvisorScope } from "./advisor-scope.ts";

type AdvisorInput = {
  eventId: string;
  approvalId: string;
  intent: AdvisorQuestionIntent;
  basis?: "manual" | "list";
  fewerInvitations?: number;
};

type AdvisorConfig = {
  allowedOrigin: string;
  projectUrl: string;
  publishableKey: string;
  integration: {
    // The adapter must atomically consume a prior approval bound to every field
    // and verify its cost ceiling and expiry. Never retry a consumed approval.
    reserve(input: AdvisorInput & { actorId: string }): Promise<boolean>;
    provider: AdvisorProvider;
  } | null;
};

function validInput(value: unknown): value is AdvisorInput {
  const intent = value && typeof value === "object" && "intent" in value ? value.intent : null;
  if (!isAdvisorIntent(intent)) return false;
  const financial = intent.kind !== "planning_gaps";
  const impact = intent.kind === "guest_count_impact";
  const keys = ["eventId", "approvalId", "intent"];
  if (financial) keys.push("basis");
  if (impact) keys.push("fewerInvitations");
  return (
    exactRecord(value, keys) &&
    uuid(value.eventId) &&
    uuid(value.approvalId) &&
    (!financial || value.basis === "manual" || value.basis === "list") &&
    (!impact || positiveCount(value.fewerInvitations))
  );
}

// Shared handler only. There is no deployed endpoint, billing adapter or default model.
export function createAdvisorHandler({
  allowedOrigin,
  projectUrl,
  publishableKey,
  integration,
}: AdvisorConfig) {
  const origin = new URL(allowedOrigin);
  if (
    origin.origin !== allowedOrigin ||
    origin.hostname.includes("*") ||
    !(
      origin.protocol === "https:" ||
      (origin.protocol === "http:" && origin.hostname === "127.0.0.1")
    ) ||
    !["http://127.0.0.1:54321", "https://ehafotldengktjwzjkch.supabase.co"].includes(projectUrl) ||
    !publishableKey.startsWith("sb_publishable_")
  )
    throw Error("Invalid advisor configuration");
  const headers = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  const fail = (status: number) =>
    Response.json({ error: "advisor_unavailable" }, { status, headers });

  return async (request: Request): Promise<Response> => {
    if (request.headers.get("origin") !== allowedOrigin) return fail(403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return fail(405);
    if (
      request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
    )
      return fail(415);
    if (!integration) return fail(503);
    const jwt = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!jwt) return fail(401);
    const input: unknown = await request.json().catch(() => null);
    if (!validInput(input)) return fail(400);

    // Per-request client. Every data read uses the verified caller's JWT under RLS.
    const client = createClient<Database>(projectUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        headers: { Authorization: "Bearer " + jwt },
        fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
      },
    });
    const auth = await client.auth.getUser(jwt).catch(() => null);
    if (!auth || auth.error || !auth.data.user) return fail(401);
    const { eventId, intent, basis, fewerInvitations } = input;
    const readScope = () => readAdvisorScope(client, eventId, intent, basis);
    try {
      const scope = await readScope();
      if (!scope) return fail(403);
      const facts =
        basis === undefined && intent.kind === "planning_gaps"
          ? buildAdvisorRequest({
              question: ADVISOR_QUESTIONS.planning_gaps,
              health: await loadAdvisorHealth(scope),
            })
          : basis && intent.kind !== "planning_gaps"
            ? await loadAdvisorFinance(scope, intent, basis, fewerInvitations)
            : null;
      if (!validateAdvisorRequest(facts)) return fail(409);
      const unchanged = async () => (await readScope())?.snapshot === scope.snapshot;
      if (!(await unchanged())) return fail(403);
      if (
        (await integration.reserve({ ...structuredClone(input), actorId: auth.data.user.id })) !==
        true
      )
        return fail(409);
      if (!(await unchanged())) return fail(403);
      const result = await requestAdvisorAdvice(integration.provider, facts);
      if (!result.ok) return fail(502);
      if (!(await unchanged())) return fail(403);
      return Response.json(result.response, { headers });
    } catch {
      return fail(503);
    }
  };
}
