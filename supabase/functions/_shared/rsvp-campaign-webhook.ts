import { createHmac, timingSafeEqual } from "node:crypto";
import { validReviewId } from "../../../src/lib/campaign-review.ts";
import { validProviderMessageId } from "./rsvp-campaign-queue.ts";
import type { createCampaignStore, VerifiedCampaignStatus } from "./rsvp-campaign-store.ts";

type Services = {
  appSecret: string;
  verifyToken: string;
  // The trusted registry must bind BOTH the WhatsApp business account and its sending number.
  resolveSender(accountId: string, phoneNumberId: string): Promise<string | null>;
  store: Pick<ReturnType<typeof createCampaignStore>, "receiveStatuses">;
  maxAgeSeconds: number;
  maxFutureSkewSeconds: number;
  now?: () => number;
};

const maxBodyBytes = 3 * 1024 * 1024;
const encoder = new TextEncoder();
function response(status: number, challenge?: string) {
  return new Response(challenge ?? null, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function verifySubscription(request: Request, expected: Uint8Array) {
  const params = new URL(request.url).searchParams;
  const single = (name: string) => {
    const values = params.getAll("hub." + name);
    return values.length === 1 ? values[0] : "";
  };
  const token = encoder.encode(single("verify_token"));
  const challenge = single("challenge");
  return single("mode") === "subscribe" &&
    challenge &&
    challenge.length <= 512 &&
    token.length === expected.length &&
    timingSafeEqual(token, expected)
    ? response(200, challenge)
    : response(403);
}

// Bound streamed requests too. Authenticate the exact bytes, never re-encoded JSON.
async function authenticatedBody(request: Request, secret: string) {
  const signature = /^sha256=([a-fA-F0-9]{64})$/.exec(
    request.headers.get("x-hub-signature-256") ?? "",
  );
  if (!signature) return response(401);
  if (Number(request.headers.get("content-length")) > maxBodyBytes) return response(413);
  const reader = request.body?.getReader();
  if (!reader) return response(400);
  const hmac = createHmac("sha256", secret);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return response(413);
      }
      hmac.update(value);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const expected = Uint8Array.from(signature[1].match(/../g)!, (pair) => Number.parseInt(pair, 16));
  if (!timingSafeEqual(expected, hmac.digest())) return response(401);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function accountId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,32}$/.test(value);
}

function statusGroups(value: unknown, now: number, options: Services) {
  if (!record(value) || value.object !== "whatsapp_business_account" || !Array.isArray(value.entry))
    return null;
  const groups = new Map<
    string,
    {
      account: string;
      phone: string;
      rows: Omit<VerifiedCampaignStatus, "senderId">[];
    }
  >();
  for (const entry of value.entry) {
    if (!record(entry) || !Array.isArray(entry.changes)) return null;
    for (const change of entry.changes) {
      if (!record(change)) return null;
      if (change.field !== "messages") continue;
      const data = change.value;
      if (!record(data)) return null;
      if (data.statuses === undefined) continue; // Never process message text, contacts or media.
      if (
        data.messaging_product !== "whatsapp" ||
        !Array.isArray(data.statuses) ||
        !accountId(entry.id) ||
        !record(data.metadata) ||
        !accountId(data.metadata.phone_number_id)
      )
        return null;
      const phone = data.metadata.phone_number_id;
      const key = entry.id + ":" + phone;
      for (const item of data.statuses) {
        if (!record(item) || typeof item.status !== "string") return null;
        const { status, id, timestamp } = item;
        if (status !== "sent" && status !== "delivered" && status !== "read" && status !== "failed")
          continue;
        if (
          !validProviderMessageId(id) ||
          typeof timestamp !== "string" ||
          !/^\d{1,12}$/.test(timestamp)
        )
          return null;
        const age = now - Number(timestamp);
        if (age > options.maxAgeSeconds || age < -options.maxFutureSkewSeconds) continue;
        let group = groups.get(key);
        if (!group) {
          group = { account: entry.id, phone, rows: [] };
          groups.set(key, group);
        }
        group.rows.push({ providerMessageId: id, status });
      }
    }
  }
  return groups.values();
}

/** Local integration contract only. No deployed endpoint, sender or outgoing API. */
export function createWhatsAppStatusHandler(services: Services) {
  const { appSecret, verifyToken, maxAgeSeconds, maxFutureSkewSeconds, now = Date.now } = services;
  if (
    typeof appSecret !== "string" ||
    !appSecret.trim() ||
    typeof verifyToken !== "string" ||
    !verifyToken.trim() ||
    verifyToken === appSecret ||
    !Number.isSafeInteger(maxAgeSeconds) ||
    maxAgeSeconds <= 0 ||
    !Number.isSafeInteger(maxFutureSkewSeconds) ||
    maxFutureSkewSeconds < 0
  ) {
    throw Error("Invalid webhook configuration");
  }
  const expected = encoder.encode(verifyToken);
  return async (request: Request): Promise<Response> => {
    if (request.method === "GET") return verifySubscription(request, expected);
    if (request.method !== "POST") return response(405);
    if (
      request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
    )
      return response(415);
    try {
      const bytes = await authenticatedBody(request, appSecret);
      if (bytes instanceof Response) return bytes;
      const seconds = Math.floor(now() / 1000);
      if (!Number.isSafeInteger(seconds)) return response(503);
      let groups;
      try {
        groups = statusGroups(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
          seconds,
          services,
        );
      } catch {
        return response(400);
      }
      if (!groups) return response(400);
      const rows: VerifiedCampaignStatus[] = [];
      for (const group of groups) {
        const senderId = await services.resolveSender(group.account, group.phone);
        if (senderId === null) continue;
        if (!validReviewId(senderId)) return response(503);
        for (const row of group.rows) rows.push({ senderId, ...row });
      }
      if (rows.length && (await services.store.receiveStatuses(rows)) !== true)
        return response(503);
      return response(200);
    } catch {
      // A provider retry is safe. Never echo or log payloads, IDs, secrets or error details.
      return response(503);
    }
  };
}
