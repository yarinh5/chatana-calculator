import { normalizePhone } from "../../../src/lib/contact-import.ts";
import { campaignTemplateTokens, campaignVariableOptions } from "../../../src/lib/rsvp-campaign.ts";
import type { CampaignTransport } from "./rsvp-campaign-dispatch.ts";

type Submission = Parameters<CampaignTransport["submit"]>[0];
type TemplateScope = Pick<Submission, "senderId" | "senderSource" | "quoteId" | "template">;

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

// Reuse the same positional template check before offering a price, before
// claiming a batch and at handoff. No recipient or link is needed here.
export function checkWhatsAppTemplate(job: TemplateScope, approved: TemplateBinding) {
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
    /\{\{|\}\}/.test(job.template)
  )
    mismatch();

  const tokens = campaignTemplateTokens(job.template);
  if (
    !tokens.includes("$קישור") ||
    tokens.some((token) => !campaignVariableOptions.some((option) => option.token === token))
  )
    mismatch();

  // Compare the approved literal text and the rendered preview independently.
  // A recipient's value can contain punctuation, a repeated name or dollar signs.
  let index = 0;
  const source = approved.body.replace(slots, (_, slot: string) => {
    if (slot !== String(index + 1) || index >= tokens.length) mismatch();
    return tokens[index++];
  });
  if (index !== tokens.length || source !== job.template) mismatch();
  return tokens.length;
}

const slots = /\{\{(\d+)\}\}/g;

export function buildWhatsAppTemplate(job: Submission, approved: TemplateBinding) {
  const count = checkWhatsAppTemplate(job, approved);
  if (normalizePhone(job.phone) !== job.phone || job.parameters.length !== count) mismatch();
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
