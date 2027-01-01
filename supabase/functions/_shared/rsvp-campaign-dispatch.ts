import { validProviderMessageId, type CampaignJob } from "./rsvp-campaign-queue.ts";
import type {
  createCampaignStore,
  CampaignWorkerPolicy,
  CampaignTemplateCheck,
} from "./rsvp-campaign-store.ts";

type Store = Pick<
  ReturnType<typeof createCampaignStore>,
  "confirmDraft" | "resumePending" | "recordClaim" | "canSubmit"
>;
type Prepared = Awaited<ReturnType<Store["confirmDraft"]>>;
type Report = { accepted: number; rejected: number; unresolved: number };

// Server boundary only. An approved adapter resolves the configured sender and
// template, honors abort and submits at most once. Never forward internal IDs,
// personal links or provider errors to the browser or application logs.
export type CampaignTransport = {
  concurrency: number;
  timeoutMs: number;
  canPrepareTemplate?: CampaignTemplateCheck;
  submit(
    request: Readonly<{
      senderId: string;
      senderSource: "central" | "couple";
      quoteId: string;
      attemptKey: string;
      phone: string;
      body: string;
      template: string;
      parameters: readonly string[];
    }>,
    signal: AbortSignal,
  ): Promise<{ kind: "accepted"; providerMessageId: string } | { kind: "rejected" | "timeout" }>;
};

export function createCampaignDispatcher(
  store: Store,
  transport: CampaignTransport,
  signal?: AbortSignal,
) {
  const { concurrency, timeoutMs } = transport;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647 ||
    typeof transport.submit !== "function" ||
    typeof store.canSubmit !== "function" ||
    typeof store.recordClaim !== "function"
  )
    throw Error("Invalid campaign transport");

  async function deliver(
    prepared: Prepared | null,
    actorId: string,
    policy: CampaignWorkerPolicy,
  ): Promise<Report> {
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

    async function authorized(job: CampaignJob, phone: string) {
      const current = await policy.authorizedPhone({
        actorId,
        eventId: queue.eventId,
        campaignId: queue.campaignId,
        guestId: job.guestId,
        draftVersion: queue.draftVersion,
        quoteId: job.quoteId,
        senderId: queue.senderId,
        senderSource: queue.senderSource,
      });
      if (!current || current !== phone) return false;
      return (await store.canSubmit(actorId, queue.eventId, queue.campaignId, job)) === true;
    }

    async function record(
      job: CampaignJob,
      outcome: Parameters<Store["recordClaim"]>[3],
    ): Promise<keyof Report> {
      // Bound the wait, not the write. The provider may already have accepted
      // the message and a late commit can still bind its ID for delivery receipts.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const saved = await Promise.race([
          store.recordClaim(queue.eventId, queue.campaignId, job, outcome),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          }),
        ]);
        return saved === true ? outcome.kind : "unresolved";
      } catch {
        return "unresolved";
      } finally {
        clearTimeout(timer);
      }
    }

    async function submit(
      job: CampaignJob,
      message: Prepared["messages"][number],
    ): Promise<keyof Report> {
      try {
        const live = () => Date.now() < job.expiresAtMs && Date.now() < message.linkExpiresAtMs;
        // Only race the checks. A late verification must never start a send.
        let allowed = false;
        if (live()) {
          let limit: ReturnType<typeof setTimeout> | undefined;
          try {
            allowed = await Promise.race([
              authorized(job, message.phone).catch(() => false),
              new Promise<false>((resolve) => {
                limit = setTimeout(() => resolve(false), timeoutMs);
              }),
            ]);
          } finally {
            clearTimeout(limit);
          }
        }
        if (!allowed || !live()) return record(job, { kind: "rejected" });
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
                template: message.template,
                parameters: message.parameters,
              },
              controller.signal,
            ),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (result?.kind === "accepted" && validProviderMessageId(result.providerMessageId)) {
          return record(job, {
            kind: "accepted",
            providerMessageId: result.providerMessageId,
          });
        }
        if (result?.kind === "rejected" && !("providerMessageId" in result)) {
          return record(job, { kind: "rejected" });
        }
      } catch {
        // Sending may have succeeded. Leave the attempt claimed.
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

  const limits = {
    timeoutMs,
    concurrency,
    signal,
    canPrepareTemplate: transport.canPrepareTemplate,
  };
  return {
    async confirmDraft(
      request: Parameters<Store["confirmDraft"]>[0],
      approval: Parameters<Store["confirmDraft"]>[1],
      policy: CampaignWorkerPolicy,
    ) {
      if (typeof policy?.authorizedPhone !== "function") throw Error("Missing campaign policy");
      const prepared = await store.confirmDraft(request, approval, policy, limits);
      return deliver(prepared, request.actorId, policy);
    },
    async resumePending(
      batch: Parameters<Store["resumePending"]>[0],
      policy: CampaignWorkerPolicy,
      nowMs: number,
    ) {
      if (typeof policy?.authorizedPhone !== "function") throw Error("Missing campaign policy");
      const prepared = await store.resumePending(batch, policy, nowMs, limits);
      return deliver(prepared, batch.actorId, policy);
    },
  };
}
