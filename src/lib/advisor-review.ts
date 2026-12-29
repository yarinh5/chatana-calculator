import { isAdvisorIntent, type AdvisorQuestionIntent } from "./ai-advisor.ts";
import { exactRecord, positiveCount, validReviewId } from "./campaign-review.ts";

export type AdvisorQuestion = {
  eventId: string;
  intent: AdvisorQuestionIntent;
  basis?: "manual" | "list";
  fewerInvitations?: number;
};

// Server-issued ceiling in the currency's minor units, never a client-calculated price.
export type AdvisorOffer = {
  approvalId: string;
  maxMinor: number;
  currency: string;
  expiresAtMs: number;
};

export function validAdvisorOffer(value: unknown): value is AdvisorOffer {
  return (
    exactRecord(value, ["approvalId", "maxMinor", "currency", "expiresAtMs"]) &&
    validReviewId(value.approvalId) &&
    typeof value.maxMinor === "number" &&
    Number.isSafeInteger(value.maxMinor) &&
    value.maxMinor >= 0 &&
    typeof value.currency === "string" &&
    /^[A-Z]{3}$/.test(value.currency) &&
    positiveCount(value.expiresAtMs) &&
    value.expiresAtMs <= 8_640_000_000_000_000
  );
}

type AdvisorReview =
  | { action: "quote"; question: AdvisorQuestion }
  | { action: "confirm"; question: AdvisorQuestion; offer: AdvisorOffer };

/** Accept only the exact, bounded fields for the selected calculation. */
export function parseAdvisorReview(input: unknown): AdvisorReview | null {
  const action = input && typeof input === "object" && "action" in input ? input.action : null;
  const intent = input && typeof input === "object" && "intent" in input ? input.intent : null;
  if ((action !== "quote" && action !== "confirm") || !isAdvisorIntent(intent)) return null;
  const keys = ["eventId", "intent", "action"];
  if (intent.kind !== "planning_gaps") keys.push("basis");
  if (intent.kind === "guest_count_impact") keys.push("fewerInvitations");
  if (action === "confirm") keys.push("confirmed", "offer");
  if (!exactRecord(input, keys) || !validReviewId(input.eventId)) return null;
  const question: AdvisorQuestion = { eventId: input.eventId, intent };
  if (intent.kind !== "planning_gaps") {
    if (input.basis !== "manual" && input.basis !== "list") return null;
    question.basis = input.basis;
  }
  if (intent.kind === "guest_count_impact") {
    if (!positiveCount(input.fewerInvitations)) return null;
    question.fewerInvitations = input.fewerInvitations;
  }
  if (action === "quote") return { action, question };
  if (input.confirmed !== true || !validAdvisorOffer(input.offer)) return null;
  return { action, question, offer: input.offer };
}
