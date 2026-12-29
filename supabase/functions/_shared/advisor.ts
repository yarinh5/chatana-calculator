import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../../src/integrations/supabase/types.ts";
import {
  ADVISOR_QUESTIONS,
  buildAdvisorRequest,
  requestAdvisorAdvice,
  validateAdvisorRequest,
} from "../../../src/lib/ai-advisor.ts";
import { parseAdvisorReview, validAdvisorOffer } from "../../../src/lib/advisor-review.ts";
import type { createAdvisorApprovals } from "./advisor-approvals.ts";
import { loadAdvisorFinance } from "./advisor-finance.ts";
import { loadAdvisorHealth } from "./advisor-health.ts";
import { readAdvisorScope } from "./advisor-scope.ts";

type AdvisorConfig = {
  allowedOrigin: string;
  projectUrl: string;
  publishableKey: string;
  integration: ReturnType<typeof createAdvisorApprovals> | null;
};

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
    const review = parseAdvisorReview(await request.json().catch(() => null));
    if (!review) return fail(400);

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
    const { eventId, intent, basis, fewerInvitations } = review.question;
    const actorQuestion = { ...review.question, actorId: auth.data.user.id };
    const readScope = () => readAdvisorScope(client, eventId, intent, basis);
    try {
      const scope = await readScope();
      if (!scope) return fail(403);
      const unchanged = async () => (await readScope())?.snapshot === scope.snapshot;
      if (review.action === "quote") {
        const offer = await integration.quote(actorQuestion);
        if (!(await unchanged())) return fail(403);
        if (!validAdvisorOffer(offer) || offer.expiresAtMs <= Date.now()) return fail(409);
        return Response.json(offer, { headers });
      }
      if (review.offer.expiresAtMs <= Date.now()) return fail(409);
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
      if (!(await unchanged())) return fail(403);
      const provider = await integration.reserve(actorQuestion, review.offer);
      if (typeof provider !== "function") return fail(409);
      if (!(await unchanged())) return fail(403);
      if (review.offer.expiresAtMs <= Date.now()) return fail(409);
      const result = await requestAdvisorAdvice(provider, facts);
      if (!result.ok) return fail(502);
      if (!(await unchanged())) return fail(403);
      return Response.json(result.response, { headers });
    } catch {
      return fail(503);
    }
  };
}
