import type { CampaignTransport } from "./rsvp-campaign-dispatch.ts";
import { validProviderMessageId } from "./rsvp-campaign-queue.ts";
import { buildWhatsAppTemplate, checkWhatsAppTemplate } from "./rsvp-campaign-template.ts";

type Submission = Parameters<CampaignTransport["submit"]>[0];
type Result = Awaited<ReturnType<CampaignTransport["submit"]>>;
type Route = Readonly<{ accountId: string; phoneNumberId: string }>;
type SenderRoute = Route & Pick<Submission, "senderId" | "senderSource">;
type SenderRegistration = SenderRoute & { readAccessToken(): string | null };
type Binding = Route & Parameters<typeof buildWhatsAppTemplate>[1];
type Options = Pick<CampaignTransport, "concurrency" | "timeoutMs"> & {
  graphVersion: string;
  // Preloaded server registry. Resolve the same account + number used by the
  // webhook, synchronously, after the dispatcher's final authorization check.
  resolve(scope: Pick<Submission, "senderId" | "senderSource" | "quoteId">): Binding | null;
  // This independent registry returns null for disconnected or revoked numbers.
  // Read the secret lazily, only for a specific authorized handoff.
  resolveRegistration(route: SenderRoute): SenderRegistration | null;
  send(request: Request): Promise<Response>;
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

/** Server only. No default network client, credentials, retries or automatic startup. */
export function createWhatsAppTemplateTransport({
  concurrency,
  timeoutMs,
  graphVersion,
  resolve,
  resolveRegistration,
  send,
}: Options): CampaignTransport {
  if (typeof graphVersion !== "string" || !/^v[1-9]\d*\.\d+$/.test(graphVersion))
    throw new Error("Invalid WhatsApp Graph API version");
  if (
    typeof resolve !== "function" ||
    typeof resolveRegistration !== "function" ||
    typeof send !== "function"
  )
    throw new Error("Missing WhatsApp template services");
  function resolveBinding({
    senderId,
    senderSource,
    quoteId,
  }: Pick<Submission, "senderId" | "senderSource" | "quoteId">) {
    if (senderSource !== "central" && senderSource !== "couple") return null;
    const binding = resolve({ senderId, senderSource, quoteId });
    if (
      !binding ||
      !validWhatsAppAccountId(binding.accountId) ||
      !validWhatsAppAccountId(binding.phoneNumberId)
    )
      return null;
    return binding;
  }
  function registrationFor({ senderId, senderSource, accountId, phoneNumberId }: Binding) {
    const registration = resolveRegistration({ senderId, senderSource, accountId, phoneNumberId });
    if (
      !registration ||
      registration.senderId !== senderId ||
      registration.senderSource !== senderSource ||
      registration.accountId !== accountId ||
      registration.phoneNumberId !== phoneNumberId ||
      typeof registration.readAccessToken !== "function"
    )
      return null;
    return registration;
  }
  return {
    concurrency,
    timeoutMs,
    canPrepareTemplate(scope) {
      let binding;
      try {
        binding = resolveBinding(scope);
        if (!binding) return false;
        checkWhatsAppTemplate(scope, binding);
      } catch {
        return false;
      }
      try {
        return registrationFor(binding) ? true : "sender_unavailable";
      } catch {
        return "sender_unavailable";
      }
    },
    async submit(job, signal) {
      if (signal.aborted) return uncertain;
      let request: Request;
      let to: string;
      try {
        const binding = resolveBinding(job);
        if (!binding) return rejected;
        const { phoneNumberId } = binding;
        const payload = buildWhatsAppTemplate(job, binding);
        if (signal.aborted) return uncertain;
        const registration = registrationFor(binding);
        if (signal.aborted) return uncertain;
        const accessToken = registration?.readAccessToken();
        if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken))
          return rejected;
        to = payload.to;
        // Keep the last consent check and HTTP handoff in the same turn.
        // Redirects must fail before a second endpoint receives the invitation.
        request = new Request(
          `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + accessToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal,
            redirect: "error",
            credentials: "omit",
            referrerPolicy: "no-referrer",
            cache: "no-store",
          },
        );
      } catch {
        return rejected;
      }
      if (signal.aborted) return uncertain;
      try {
        const response = await send(request);
        if (signal.aborted || response.redirected) return uncertain;
        const data: unknown = await response.json();
        return signal.aborted ? uncertain : submissionResult(response.status, data, to);
      } catch {
        return uncertain;
      }
    },
  };
}
