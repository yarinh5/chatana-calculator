import { createCampaignDispatcher, type CampaignTransport } from "./rsvp-campaign-dispatch.ts";
import type { createCampaignStore, CampaignWorkerPolicy } from "./rsvp-campaign-store.ts";

type ScheduleStore = Pick<
  ReturnType<typeof createCampaignStore>,
  "pending" | "expire" | "resumePending" | "confirmDraft" | "recordClaim" | "canSubmit"
>;

type ScheduleOptions = {
  store: ScheduleStore;
  eligibility: CampaignWorkerPolicy;
  transport: CampaignTransport;
  batchSize: number;
  pollIntervalMs: number;
  signal: AbortSignal;
};

function waitForPoll(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Consume on a trusted server with for-await. Nothing starts on import.
 * The host supplies its own approved adapter, policy and shutdown signal.
 * Interrupt pre-claim checks on shutdown and finish binding existing claims.
 */
export async function* runCampaignScheduler({
  store,
  eligibility,
  transport,
  batchSize,
  pollIntervalMs,
  signal,
}: ScheduleOptions) {
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs < 1 ||
    pollIntervalMs > 2147483647 ||
    typeof eligibility?.verify !== "function" ||
    typeof eligibility?.authorizedPhone !== "function" ||
    !transport
  )
    throw Error("Invalid campaign scheduler configuration");
  const dispatcher = createCampaignDispatcher(store, transport, signal);
  let after: Parameters<ScheduleStore["pending"]>[1];
  while (!signal.aborted) {
    const report = {
      expired: 0,
      expiryFailed: false,
      discoveryFailed: false,
      inspected: 0,
      batchErrors: 0,
      accepted: 0,
      rejected: 0,
      unresolved: 0,
    };
    try {
      // Expired reservations never appear on the list of due batches.
      report.expired = await store.expire(batchSize, signal);
    } catch {
      report.expiryFailed = true;
    }

    let page;
    if (!signal.aborted) {
      try {
        page = await store.pending(batchSize, after, signal);
      } catch {
        report.discoveryFailed = true;
      }
    }
    if (page) {
      for (const reservation of page) {
        if (signal.aborted) break;
        const { quoteId, scheduledAtMs } = reservation;
        // Advance even when permission, consent or the approved draft changed.
        after = { quoteId, scheduledAtMs };
        report.inspected++;
        try {
          const result = await dispatcher.resumePending(reservation, eligibility, Date.now());
          report.accepted += result.accepted;
          report.rejected += result.rejected;
          report.unresolved += result.unresolved;
        } catch {
          // The claim may already have committed. Only rediscover through the
          // database. Never replay a payload or disclose the original error.
          report.batchErrors++;
        }
      }
      if (page.length < batchSize) after = undefined;
    }
    yield report;
    if (!signal.aborted && (!after || report.discoveryFailed))
      await waitForPoll(pollIntervalMs, signal);
  }
}
