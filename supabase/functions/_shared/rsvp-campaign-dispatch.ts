import { validProviderMessageId, type CampaignJob } from "./rsvp-campaign-queue.ts";
import type { createCampaignStore } from "./rsvp-campaign-store.ts";

type Store = Pick<
  ReturnType<typeof createCampaignStore>,
  "confirmDraft" | "resumePending" | "recordClaim"
>;
type Prepared = Awaited<ReturnType<Store["confirmDraft"]>>;
type Report = { accepted: number; rejected: number; unresolved: number };

// Server boundary only. An approved adapter resolves the configured sender and
// template, honors abort and submits at most once. Never forward internal IDs,
// personal links or provider errors to the browser or application logs.
export type CampaignTransport = {
  concurrency: number;
  timeoutMs: number;
  submit(
    request: Readonly<{
      senderId: string;
      senderSource: "central" | "couple";
      quoteId: string;
      attemptKey: string;
      phone: string;
      body: string;
    }>,
    signal: AbortSignal,
  ): Promise<{ kind: "accepted"; providerMessageId: string } | { kind: "rejected" | "timeout" }>;
};

export function createCampaignDispatcher(store: Store, transport: CampaignTransport) {
  const { concurrency, timeoutMs } = transport;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    typeof transport.submit !== "function" ||
    typeof store.recordClaim !== "function"
  )
    throw Error("Invalid campaign transport");

  async function deliver(prepared: Prepared | null): Promise<Report> {
    const report = { accepted: 0, rejected: 0, unresolved: 0 };
    if (!prepared || (!prepared.claims.length && !prepared.messages.length)) return report;
    const { queue, claims, messages } = prepared;
    // No dispatch from a stored queue, status response or losing claim. Check
    // the whole binding before handing the first personal message to an adapter.
    const byKey = new Map(claims.map((job) => [job.key, job]));
    if (queue.cancelled || claims.length !== messages.length || byKey.size !== claims.length)
      throw Error("Invalid campaign handoff");
    const batch = messages.map((message) => {
      const job = byKey.get(message.key);
      if (
        !job?.claimed ||
        job.status !== "queued" ||
        job.providerMessageId !== null ||
        job.guestId !== message.guestId ||
        message.senderId !== queue.senderId ||
        job.key !== JSON.stringify([queue.eventId, queue.campaignId, job.guestId, job.attempt])
      )
        throw Error("Invalid campaign handoff");
      byKey.delete(job.key);
      return { job, message };
    });

    async function submit(
      job: CampaignJob,
      message: Prepared["messages"][number],
    ): Promise<keyof Report> {
      try {
        // A long batch can outlive its approval. This attempt never reached the provider.
        if (Date.now() >= job.expiresAtMs) {
          return (await store.recordClaim(queue.eventId, queue.campaignId, job, {
            kind: "rejected",
          }))
            ? "rejected"
            : "unresolved";
        }
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            resolve(null);
            controller.abort();
          }, timeoutMs);
        });
        let result;
        try {
          result = await Promise.race([
            timeout,
            transport.submit(
              {
                senderId: queue.senderId,
                senderSource: queue.senderSource,
                quoteId: job.quoteId,
                attemptKey: job.key,
                phone: message.phone,
                body: message.body,
              },
              controller.signal,
            ),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (result?.kind === "accepted" && validProviderMessageId(result.providerMessageId)) {
          const bound = await store.recordClaim(queue.eventId, queue.campaignId, job, {
            kind: "accepted",
            providerMessageId: result.providerMessageId,
          });
          return bound ? "accepted" : "unresolved";
        }
        if (result?.kind === "rejected" && !("providerMessageId" in result)) {
          const failed = await store.recordClaim(queue.eventId, queue.campaignId, job, {
            kind: "rejected",
          });
          return failed ? "rejected" : "unresolved";
        }
      } catch {
        // Sending or binding may have succeeded. Leave the attempt claimed.
        // Never retry an uncertain submission, even if other attempts succeed.
      }
      return "unresolved";
    }

    let cursor = 0;
    async function worker() {
      while (cursor < batch.length) {
        const { job, message } = batch[cursor++];
        const outcome = await submit(job, message);
        report[outcome]++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker));
    return report;
  }

  return {
    async confirmDraft(...args: Parameters<Store["confirmDraft"]>) {
      return deliver(await store.confirmDraft(...args));
    },
    async resumePending(...args: Parameters<Store["resumePending"]>) {
      return deliver(await store.resumePending(...args));
    },
  };
}
