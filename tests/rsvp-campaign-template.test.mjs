import assert from "node:assert/strict";
import { test } from "node:test";
import {
  campaignEditorTemplate,
  prepareSelectedCampaignPreview,
} from "../src/lib/rsvp-campaign.ts";
import { buildWhatsAppTemplate } from "../supabase/functions/_shared/rsvp-campaign-template.ts";

const link = "https://wedding.example.test/rsvp/example";
const person = {
  guestId: "one",
  firstName: "יעל",
  phone: "0501000451",
  rsvpLink: { issuedForGuestId: "one", url: link },
};
const variables = {
  coupleNames: "יעל ואור",
  venueName: "גן, יעל · $שם_פרטי",
  weddingDate: "29/02/2028",
};
const template = campaignEditorTemplate(
  "שלום $שם פרטי, הזמנה של $שמות_הזוג · $שם_האולם · $תאריך_החתונה. $שם_פרטי, לאישור $קישור",
);
const values = [
  "יעל",
  variables.coupleNames,
  variables.venueName,
  variables.weddingDate,
  "יעל",
  link,
];
const binding = {
  senderId: "sender",
  senderSource: "couple",
  quoteId: "quote",
  sourceTemplate: template,
  status: "APPROVED",
  name: "invitation",
  language: "he",
  body: "שלום {{1}}, הזמנה של {{2}} · {{3}} · {{4}}. {{5}}, לאישור {{6}}",
};
function prepare(personData = person, options = { includeParameters: true }) {
  return prepareSelectedCampaignPreview([personData], template, variables, options)[0];
}
const row = prepare();
const job = {
  phone: row.normalizedPhone,
  template,
  body: row.message,
  parameters: row.parameters,
  attemptKey: "private",
  senderId: "sender",
  senderSource: "couple",
  quoteId: "quote",
};

test("positional WhatsApp body preserves Hebrew, repeated names, punctuation and literal tokens for either sender", () => {
  assert.deepEqual(row.parameters, values);
  assert.equal(
    job.body,
    "שלום יעל, הזמנה של יעל ואור · גן, יעל · $שם_פרטי · 29/02/2028. יעל, לאישור " + link,
  );
  for (const senderSource of ["central", "couple"]) {
    const payload = buildWhatsAppTemplate({ ...job, senderSource }, { ...binding, senderSource });
    assert.deepEqual(payload, {
      messaging_product: "whatsapp",
      to: "972501000451",
      type: "template",
      template: {
        name: "invitation",
        language: { code: "he" },
        components: [{ type: "body", parameters: values.map((text) => ({ type: "text", text })) }],
      },
    });
  }
});

test("browser previews, placeholder links, invalid phones and links for other groups expose no transport values", () => {
  for (const preview of [
    prepare(person, {}),
    prepare(person, { linkMode: "placeholder", includeParameters: true }),
    prepare({ ...person, phone: null }),
    prepare({ ...person, guestId: "other" }),
  ]) {
    assert.equal("parameters" in preview, false);
  }
});

test("approval binds sender, source, quote, canonical template, status, language and literal body", () => {
  for (const change of [
    { senderSource: "central" },
    { senderId: "other" },
    { quoteId: "other" },
    { sourceTemplate: template.replace("$שם_פרטי", "$שם_האולם") },
    { status: "PENDING" },
    { name: " " },
    { language: "" },
    { body: binding.body + "!" },
    { body: binding.body.replace("{{1}}", "{{2}}") },
    { body: binding.body.replace("{{1}}", "{{01}}") },
    { body: binding.body.replace("{{6}}", "$קישור") },
  ]) {
    assert.throws(() => buildWhatsAppTemplate(job, { ...binding, ...change }), {
      message: "Campaign template mismatch",
    });
  }
});

test("reject mismatched parameters, incomplete links and body drift without echoing personal data", () => {
  for (const change of [
    { phone: "0501000451" },
    { body: job.body + "!" },
    { parameters: values.slice(1) },
    { parameters: [...values, link] },
    { parameters: values.toReversed() },
    { parameters: [...values.slice(0, -1), ""] },
  ]) {
    assert.throws(() => buildWhatsAppTemplate({ ...job, ...change }, binding), {
      message: "Campaign template mismatch",
    });
  }
  for (const [sourceTemplate, body] of [
    ["שלום $שם_פרטי", "שלום {{1}}"],
    ["{{1}} $קישור", "{{1}} {{2}}"],
    ["$unknown $קישור", "{{1}} {{2}}"],
  ]) {
    assert.throws(
      () =>
        buildWhatsAppTemplate(
          { ...job, template: sourceTemplate, parameters: ["יעל", link], body: "יעל " + link },
          { ...binding, sourceTemplate, body },
        ),
      { message: "Campaign template mismatch" },
    );
  }
});
