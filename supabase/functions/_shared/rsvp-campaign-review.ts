import {
  exactRecord,
  positiveCount,
  validReviewId,
  validApproval,
  validCampaignOffer,
  validCampaignHistory,
  validDeliveryDetails,
  validPreviousInvitations,
  validCampaignStatus,
} from "../../../src/lib/campaign-review.ts";
import {
  CampaignOfferChanged,
  CampaignQuoteBlocked,
  type createCampaignStore,
  type CampaignPricingPolicy,
  type CampaignWorkerPolicy,
} from "./rsvp-campaign-store.ts";

import { createCampaignDispatcher, type CampaignTransport } from "./rsvp-campaign-dispatch.ts";
type Store = ReturnType<typeof createCampaignStore>;
type ReviewServices = {
  allowedOrigin: string;
  auth: {
    getUser(jwt: string): Promise<{ data: { user: { id: string } | null }; error: unknown }>;
  };
  store: Pick<
    Store,
    | "quoteDraft"
    | "confirmDraft"
    | "recordClaim"
    | "canSubmit"
    | "resumePending"
    | "draftStatus"
    | "history"
    | "deliveryDetails"
    | "previousInvitations"
    | "cancelApproval"
  >;
  pricing: CampaignPricingPolicy;
  eligibility: CampaignWorkerPolicy;
  transport?: CampaignTransport;
};

// Deliberately no deployed endpoint or default provider. Authenticate the caller
// with Supabase Auth before dispatch, keeping service-role queries server-side.
export function createCampaignReviewHandler(services: ReviewServices) {
  const { allowedOrigin, auth, store, pricing, eligibility, transport } = services;
  const dispatcher =
    transport && typeof eligibility?.authorizedPhone === "function"
      ? createCampaignDispatcher(store, transport)
      : null;
  const origin = new URL(allowedOrigin);
  if (
    origin.origin !== allowedOrigin ||
    !(
      origin.protocol === "https:" ||
      (origin.protocol === "http:" && origin.hostname === "127.0.0.1")
    )
  )
    throw Error("Invalid review origin");
  return async (request: Request): Promise<Response> => {
    const headers = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    const fail = (status: number) =>
      Response.json({ error: "campaign_review_unavailable" }, { status, headers });
    if (request.headers.get("origin") !== allowedOrigin) return fail(403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return fail(405);
    if (
      request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
    )
      return fail(415);
    const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return fail(401);
    let actorId: string;
    try {
      const result = await auth.getUser(token);
      if (result.error || !validReviewId(result.data.user?.id)) return fail(401);
      actorId = result.data.user.id;
    } catch {
      return fail(401);
    }
    const body: unknown = await request.json().catch(() => null);
    const action = body && typeof body === "object" && "action" in body ? body.action : null;
    if (action === "history" || action === "previousInvitations") {
      if (!exactRecord(body, ["action", "eventId"]) || !validReviewId(body.eventId))
        return fail(400);
      try {
        if (action === "previousInvitations") {
          const excludedGuestIds = await store.previousInvitations({
            actorId,
            eventId: body.eventId,
          });
          if (!validPreviousInvitations(excludedGuestIds)) return fail(502);
          return Response.json({ excludedGuestIds }, { headers });
        }
        const history = await store.history({ actorId, eventId: body.eventId });
        if (!validCampaignHistory(history)) return fail(502);
        return Response.json({ history }, { headers });
      } catch {
        return fail(502);
      }
    }
    if (
      action !== "quote" &&
      action !== "confirm" &&
      action !== "status" &&
      action !== "cancel" &&
      action !== "deliveryDetails"
    )
      return fail(400);
    const field =
      action === "quote" ? "previewDigest" : action === "confirm" ? "approval" : "quoteId";
    if (
      !exactRecord(body, ["action", "eventId", "draftVersion", field]) ||
      !validReviewId(body.eventId) ||
      !positiveCount(body.draftVersion)
    )
      return fail(400);
    const scope = { actorId, eventId: body.eventId, draftVersion: body.draftVersion };
    try {
      if (action === "quote") {
        if (typeof body.previewDigest !== "string" || !/^[0-9a-f]{64}$/.test(body.previewDigest))
          return fail(400);
        if (!pricing?.quote || !eligibility?.verify || !dispatcher || !transport) return fail(503);
        const offer = await store.quoteDraft(scope, pricing, body.previewDigest, {
          source: eligibility,
          timeoutMs: transport.timeoutMs,
          canPrepareTemplate: transport.canPrepareTemplate,
          signal: request.signal,
        });
        if (!validCampaignOffer(offer) || offer.draftVersion !== scope.draftVersion)
          return fail(502);
        return Response.json({ offer }, { headers });
      }
      let quoteId: string;
      let blocked: CampaignQuoteBlocked["reason"] | "campaign_offer_changed" | undefined;
      if (action === "confirm") {
        if (!validApproval(body.approval)) return fail(400);
        if (!eligibility?.verify || !dispatcher) return fail(503);
        quoteId = body.approval.quoteId;
        try {
          const report = await dispatcher.confirmDraft(scope, body.approval, eligibility);
          if (report.unresolved) return fail(502);
        } catch (error) {
          // Only definite refusals before the commit allow a new quote.
          // A concurrent confirmation may already have booked this offer.
          if (error instanceof CampaignOfferChanged) blocked = "campaign_offer_changed";
          else if (
            error instanceof CampaignQuoteBlocked &&
            (error.reason === "campaign_template_unavailable" ||
              error.reason === "campaign_sender_unavailable")
          )
            blocked = error.reason;
          else throw error;
        }
      } else {
        if (!validReviewId(body.quoteId)) return fail(400);
        quoteId = body.quoteId;
        if (action === "deliveryDetails") {
          const details = await store.deliveryDetails(scope, quoteId);
          if (!validDeliveryDetails(details)) return fail(502);
          return Response.json({ details }, { headers });
        }
        if (action === "cancel" && !(await store.cancelApproval(scope, quoteId))) return fail(409);
      }
      const status = await store.draftStatus(scope, quoteId);
      if (status !== null && !validCampaignStatus(status)) return fail(502);
      if (blocked && status === null)
        return Response.json({ error: blocked }, { status: 409, headers });
      if (action === "cancel" && (!status?.cancelled || status.claimed)) return fail(502);
      if (status && !status.claimed && !status.cancelled) {
        // A reservation can still be blocked. Use the same current decision as
        // history, including a claim or cancellation between the two reads.
        const history = await store.history({ actorId, eventId: scope.eventId });
        if (!validCampaignHistory(history)) return fail(502);
        const current = history.find((entry) => entry.quoteId === quoteId);
        if (
          !current ||
          current.draftVersion !== scope.draftVersion ||
          current.status.recipients !== status.recipients ||
          current.status.scheduledAtMs !== status.scheduledAtMs
        )
          return fail(502);
        return Response.json({ status: current.status, blockedBy: current.blockedBy }, { headers });
      }
      return Response.json({ status }, { headers });
    } catch (error) {
      if (action === "quote" && error instanceof CampaignQuoteBlocked)
        return Response.json({ error: error.reason }, { status: 409, headers });
      // A failed transport might follow a committed approval. The only safe
      // browser follow-up is a status lookup. Never expose exception details.
      return fail(action === "quote" ? 409 : 502);
    }
  };
}
