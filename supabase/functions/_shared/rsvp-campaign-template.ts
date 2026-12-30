import { normalizePhone } from "../../../src/lib/contact-import.ts";
import { campaignTemplateTokens, campaignVariableOptions } from "../../../src/lib/rsvp-campaign.ts";
import type { CampaignTransport } from "./rsvp-campaign-dispatch.ts";

type Submission = Parameters<CampaignTransport["submit"]>[0];

// A future server adapter resolves this mapping from its verified sender and
// quote. The browser cannot supply an approval, a language or a provider name.
type TemplateBinding = Readonly<{
  senderId: string;
  senderSource: Submission["senderSource"];
  quoteId: string;
  sourceTemplate: string;
  status: string;
  name: string;
  language: string;
  body: string;
}>;

function mismatch(): never {
  throw new Error("Campaign template mismatch");
}

// Offline contract for positional, text-only WhatsApp templates. No HTTP,
// queue persistence, or fallback to a free-form message on a failed match.
export function buildWhatsAppTemplate(job: Submission, approved: TemplateBinding) {
  if (
    approved.status !== "APPROVED" ||
    !approved.name.trim() ||
    !approved.language.trim() ||
    !job.senderId ||
    !job.quoteId ||
    job.senderId !== approved.senderId ||
    job.senderSource !== approved.senderSource ||
    job.quoteId !== approved.quoteId ||
    job.template !== approved.sourceTemplate ||
    /\{\{|\}\}/.test(job.template) ||
    normalizePhone(job.phone) !== job.phone
  )
    mismatch();

  const tokens = campaignTemplateTokens(job.template);
  if (
    !tokens.includes("$קישור") ||
    tokens.some((token) => !campaignVariableOptions.some((option) => option.token === token)) ||
    tokens.length !== job.parameters.length
  )
    mismatch();

  // Compare the approved literal text and the rendered preview independently.
  // A recipient's value can contain punctuation, a repeated name or dollar signs.
  const slots = /\{\{(\d+)\}\}/g;
  let index = 0;
  const source = approved.body.replace(slots, (_, slot: string) => {
    if (slot !== String(index + 1) || index >= tokens.length) mismatch();
    return tokens[index++];
  });
  if (index !== tokens.length || source !== job.template) mismatch();
  const rendered = approved.body.replace(slots, (_, slot: string) => {
    const value = job.parameters[Number(slot) - 1];
    if (typeof value !== "string" || !value.trim()) mismatch();
    return value;
  });
  if (rendered !== job.body) mismatch();

  return {
    messaging_product: "whatsapp",
    to: job.phone.slice(1),
    type: "template",
    template: {
      name: approved.name,
      language: { code: approved.language },
      components: [
        { type: "body", parameters: job.parameters.map((text) => ({ type: "text", text })) },
      ],
    },
  } as const;
}
