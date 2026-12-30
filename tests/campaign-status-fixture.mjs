import { createHmac, randomUUID } from "node:crypto";
import { createWhatsAppStatusHandler } from "../supabase/functions/_shared/rsvp-campaign-webhook.ts";

// Use only synthetic sender bindings. No network, credentials or provider registration.
export function signedStatusCallback(
  store,
  senderId,
  { accountId, phoneNumberId } = { accountId: "100", phoneNumberId: "200" },
) {
  const appSecret = randomUUID();
  const handle = createWhatsAppStatusHandler({
    appSecret,
    verifyToken: randomUUID(),
    maxAgeSeconds: 7 * 24 * 3600,
    maxFutureSkewSeconds: 30,
    store,
    resolveSender: async (account, phone) =>
      account === accountId && phone === phoneNumberId ? senderId : null,
  });
  return async (updates, validSignature = true) => {
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: accountId,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: phoneNumberId },
                statuses: updates.map(([id, status, recipient_id = "972500000000"]) => ({
                  id,
                  status,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  recipient_id,
                })),
              },
            },
          ],
        },
      ],
    });
    const signature = createHmac("sha256", validSignature ? appSecret : randomUUID())
      .update(body)
      .digest("hex");
    const response = await handle(
      new Request("https://wedding.example.test/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": "sha256=" + signature,
        },
        body,
      }),
    );
    return response.status;
  };
}
