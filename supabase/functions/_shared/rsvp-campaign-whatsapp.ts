import type { CampaignTransport } from "./rsvp-campaign-dispatch.ts";
import { validProviderMessageId } from "./rsvp-campaign-queue.ts";
import { buildWhatsAppTemplate } from "./rsvp-campaign-template.ts";

type Submission = Parameters<CampaignTransport["submit"]>[0];
type Result = Awaited<ReturnType<CampaignTransport["submit"]>>;
type Route = Readonly<{ accountId: string; phoneNumberId: string }>;
type Binding = Route & Parameters<typeof buildWhatsAppTemplate>[1];
type Options = Pick<CampaignTransport, "concurrency" | "timeoutMs"> & {
  // Preloaded server registry. Resolve the same account + number used by the
  // webhook, synchronously, after the dispatcher's final authorization check.
  resolve(scope: Pick<Submission, "senderId" | "senderSource" | "quoteId">): Binding | null;
  postTemplate(
    route: Route,
    payload: ReturnType<typeof buildWhatsAppTemplate>,
    signal: AbortSignal,
  ): Promise<Response>;
};

export function validWhatsAppAccountId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,32}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// The dispatcher's timeout outcome leaves the claim unresolved. Once handed
// off, even a failed read may mean that a message is already on its way.
const uncertain = { kind: "timeout" } as const;
const rejected = { kind: "rejected" } as const;

function whatsappRecord(value: unknown): value is Record<string, unknown> {
  return (
    record(value) && (!("messaging_product" in value) || value.messaging_product === "whatsapp")
  );
}

function submissionResult(status: number, data: unknown, to: string): Result {
  if (!whatsappRecord(data) || "errors" in data) return uncertain;
  if ("error" in data) {
    // Only explicit template refusals. A paused template rejection is distinct
    // from an accepted message whose delivery is temporarily paused.
    const error = data.error;
    return status === 400 &&
      !("messages" in data) &&
      !("contacts" in data) &&
      whatsappRecord(error) &&
      (!("error_data" in error) || whatsappRecord(error.error_data)) &&
      typeof error.code === "number" &&
      [132000, 132001, 132012, 132015, 132016].includes(error.code)
      ? rejected
      : uncertain;
  }
  if (status !== 200 || !Array.isArray(data.messages) || data.messages.length !== 1)
    return uncertain;

  if ("contacts" in data) {
    if (!Array.isArray(data.contacts) || data.contacts.length !== 1) return uncertain;
    const contact = data.contacts[0];
    if (
      !whatsappRecord(contact) ||
      (contact.input !== to && contact.input !== "+" + to) ||
      ("wa_id" in contact && contact.wa_id !== to)
    )
      return uncertain;
  }

  const message = data.messages[0];
  if (
    !whatsappRecord(message) ||
    "error" in message ||
    "errors" in message ||
    !validProviderMessageId(message.id) ||
    !/^wamid\.[A-Za-z0-9+/_=-]+$/.test(message.id) ||
    ("message_status" in message &&
      message.message_status !== "accepted" &&
      message.message_status !== "held_for_quality_assessment" &&
      message.message_status !== "paused")
  )
    return uncertain;
  // Binding the ID keeps the job queued. Only a verified webhook advances it.
  return { kind: "accepted", providerMessageId: message.id };
}

/** Server only. No built-in HTTP client, credentials, retries or automatic startup. */
export function createWhatsAppTemplateTransport({
  concurrency,
  timeoutMs,
  resolve,
  postTemplate,
}: Options): CampaignTransport {
  if (typeof resolve !== "function" || typeof postTemplate !== "function")
    throw new Error("Missing WhatsApp template services");
  return {
    concurrency,
    timeoutMs,
    async submit(job, signal) {
      if (signal.aborted) return uncertain;
      let route: Route;
      let payload: ReturnType<typeof buildWhatsAppTemplate>;
      try {
        const { senderId, senderSource, quoteId } = job;
        const binding = resolve({ senderId, senderSource, quoteId });
        if (
          !binding ||
          (senderSource !== "central" && senderSource !== "couple") ||
          !validWhatsAppAccountId(binding.accountId) ||
          !validWhatsAppAccountId(binding.phoneNumberId)
        )
          return rejected;
        route = { accountId: binding.accountId, phoneNumberId: binding.phoneNumberId };
        payload = buildWhatsAppTemplate(job, binding);
      } catch {
        return rejected;
      }
      if (signal.aborted) return uncertain;
      try {
        const to = payload.to;
        const response = await postTemplate(route, payload, signal);
        if (signal.aborted || response.redirected) return uncertain;
        const data: unknown = await response.json();
        return signal.aborted ? uncertain : submissionResult(response.status, data, to);
      } catch {
        return uncertain;
      }
    },
  };
}
