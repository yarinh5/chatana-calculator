import type { AdvisorProvider } from "../../../src/lib/ai-advisor.ts";
import {
  validAdvisorOffer,
  type AdvisorOffer,
  type AdvisorQuestion,
} from "../../../src/lib/advisor-review.ts";

export type AdvisorActorQuestion = AdvisorQuestion & { actorId: string };

type Pricing = {
  // Trusted server policy. Both operations must be free of charge. Only the
  // returned adapter may dispatch, enforcing the verified ceiling and expiry.
  quote(scope: AdvisorActorQuestion): Promise<AdvisorOffer | null>;
  bind(scope: AdvisorActorQuestion, offer: AdvisorOffer): Promise<AdvisorProvider | null>;
};

type Service = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
};

/** Server-only service client. No aggregates, JWT, free text or model answer is persisted. */
export function createAdvisorApprovals(service: Service, pricing: Pricing) {
  async function claim(
    name: "record_advisor_offer" | "consume_advisor_offer",
    scope: AdvisorActorQuestion,
    offer: AdvisorOffer,
  ) {
    const { data, error } = await service.rpc(name, {
      _approval_id: offer.approvalId,
      _actor_id: scope.actorId,
      _event_id: scope.eventId,
      _topic: scope.intent.kind,
      _basis: scope.basis ?? null,
      _target_amount: scope.intent.kind === "saving_target" ? scope.intent.targetAmount : null,
      _fewer_invitations: scope.fewerInvitations ?? null,
      _max_minor: offer.maxMinor,
      _currency: offer.currency,
      _expires_ms: offer.expiresAtMs,
    });
    if (error !== null || typeof data !== "boolean") throw Error("Advisor approval unavailable");
    return data;
  }

  return {
    async quote(scope: AdvisorActorQuestion): Promise<AdvisorOffer | null> {
      const offer = structuredClone(await pricing.quote(structuredClone(scope)));
      if (!validAdvisorOffer(offer) || offer.expiresAtMs <= Date.now()) return null;
      return (await claim("record_advisor_offer", scope, offer)) ? offer : null;
    },
    async reserve(
      scope: AdvisorActorQuestion,
      offer: AdvisorOffer,
    ): Promise<AdvisorProvider | null> {
      if (!validAdvisorOffer(offer) || offer.expiresAtMs <= Date.now()) return null;
      if (!(await claim("consume_advisor_offer", scope, offer))) return null;
      // From here on even a denial or network failure requires a new approval.
      return pricing.bind(structuredClone(scope), structuredClone(offer));
    },
  };
}
