import { prepareCampaignPreview } from "../../../src/lib/rsvp-campaign.ts";
import {
  applyCampaignReceipt,
  planCampaignDispatch,
  recordCampaignSubmission,
  type CampaignChecks,
  type CampaignConfirmation,
  type CampaignJob,
  type CampaignQueue,
  type CampaignQuote,
} from "./rsvp-campaign-queue.ts";

type ServiceClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
};

type PendingBatch = {
  eventId: string;
  campaignId: string;
  actorId: string;
  capacityId: string;
  quoteId: string;
  scheduledAtMs: number;
  expiresAtMs: number;
  confirmation: CampaignConfirmation;
};

function internalId(value: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
  )
    throw new Error("Invalid campaign identifier");
  return value;
}

function scope(eventId: string, campaignId: string) {
  return { _event_id: internalId(eventId), _campaign_id: internalId(campaignId) };
}

function rsvpToken(origin: string, url: string | undefined): string {
  if (url?.startsWith(origin)) {
    // Literal comparison also rejects credentials, path traversal, queries, and fragments.
    const path = url.slice(origin.length);
    const token = /^\/rsvp\/([A-Za-z0-9_-]{43})$/u.exec(path)?.[1];
    if (token && new URL(url).origin === origin) return token;
  }
  throw new Error("Invalid campaign RSVP link");
}

async function fieldDigest(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function restoreQueue(data: unknown, eventId: string, campaignId: string): CampaignQueue | null {
  if (data === null) return null;
  const queue = data as Omit<CampaignQueue, "jobs"> & { jobs: Omit<CampaignJob, "key">[] };
  if (
    queue?.eventId !== eventId ||
    queue.campaignId !== campaignId ||
    !Number.isSafeInteger(queue.draftVersion) ||
    queue.draftVersion < 1 ||
    !["central", "couple"].includes(queue.senderSource) ||
    typeof queue.cancelled !== "boolean" ||
    !Array.isArray(queue.jobs) ||
    !queue.jobs.length
  )
    throw new Error("Invalid stored campaign");
  internalId(queue.senderId);
  const jobs = queue.jobs.map((job) => {
    if (
      !Number.isSafeInteger(job?.attempt) ||
      job.attempt < 1 ||
      !Number.isSafeInteger(job.scheduledAtMs) ||
      !Number.isSafeInteger(job.expiresAtMs) ||
      !Number.isSafeInteger(job.totalMinor) ||
      !/^[A-Z]{3}$/.test(job.currency) ||
      typeof job.claimed !== "boolean" ||
      typeof job.issueOnClaim !== "boolean" ||
      !["queued", "sent", "delivered", "read", "failed", "cancelled"].includes(job.status) ||
      !(job.providerMessageId === null || typeof job.providerMessageId === "string")
    )
      throw new Error("Invalid stored campaign attempt");
    internalId(job.guestId);
    internalId(job.revision);
    internalId(job.quoteId);
    const key = JSON.stringify([eventId, campaignId, job.guestId, job.attempt]);
    return { ...job, key };
  });
  return { ...queue, jobs };
}

// The issuer returns bearer tokens once, to the winning worker only. Map by
// guest UUID, never by response order, and reject the entire response on error.
function outboundMessages(
  publicOrigin: string,
  claims: readonly CampaignJob[],
  current: CampaignChecks,
  links: unknown[],
  nowMs: number,
) {
  const missing = new Set(claims.filter((job) => job.issueOnClaim).map((job) => job.guestId));
  const issued = new Map<string, string>();
  const urls = new Set(current.recipients.flatMap((r) => (r.rsvpLink ? [r.rsvpLink.url] : [])));
  for (const raw of links) {
    const link = raw as { guestId: string; token: string; expiresAtMs: number };
    if (
      !link ||
      !missing.delete(link.guestId) ||
      typeof link.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(link.token) ||
      !Number.isSafeInteger(link.expiresAtMs) ||
      link.expiresAtMs <= nowMs
    )
      throw new Error("Invalid campaign link issue");
    const url = publicOrigin + "/rsvp/" + link.token;
    if (urls.has(url)) throw new Error("Repeated campaign link issue");
    urls.add(url);
    issued.set(link.guestId, url);
  }
  if (missing.size) throw new Error("Incomplete campaign link issue");
  if (!claims.length) return [];
  const previews = new Map(
    prepareCampaignPreview(
      current.recipients.map((row) => {
        const url = issued.get(row.guestId);
        return url ? { ...row, rsvpLink: { issuedForGuestId: row.guestId, url } } : row;
      }),
      { kind: "all" },
      current.template,
      current.variables,
    ).map((row) => [row.guestId, row]),
  );
  return claims.map((job) => {
    const row = previews.get(job.guestId);
    if (!row?.message || !row.normalizedPhone) throw new Error("Invalid outbound message");
    return {
      key: job.key,
      guestId: job.guestId,
      senderId: current.senderId,
      phone: row.normalizedPhone,
      body: row.message,
    };
  });
}

/** Server only. Origin, actor, quote, recipient checks and receipt verification are trusted inputs. */
export function createCampaignStore(serviceClient: ServiceClient, publicOrigin: string) {
  const origin = new URL(publicOrigin);
  if (origin.protocol !== "https:" || origin.origin !== publicOrigin)
    throw new Error("Canonical HTTPS campaign origin required");

  async function call(name: string, args: Record<string, unknown>) {
    try {
      const response = await serviceClient.rpc(name, args);
      if (response.error === null && response.data !== undefined) return response.data;
    } catch {
      // Transport errors can contain request data. Never retry an ambiguous commit here.
    }
    throw new Error(`Campaign storage failed: ${name}`);
  }

  async function write(name: string, args: Record<string, unknown>) {
    const value = await call(name, args);
    if (typeof value !== "boolean") throw new Error("Invalid campaign write response");
    return value;
  }

  async function load(eventId: string, campaignId: string) {
    const data = await call("read_campaign_queue", scope(eventId, campaignId));
    return restoreQueue(data, eventId, campaignId);
  }

  async function plan(
    actorId: string,
    capacityId: string,
    quote: CampaignQuote,
    confirmation: CampaignConfirmation | null,
    current: CampaignChecks,
    nowMs: number,
  ) {
    // Keep the exact approval and recipient snapshot stable across the database calls.
    ({ quote, current, confirmation } = structuredClone({ quote, current, confirmation }));
    const { eventId, campaignId } = quote;
    const prior = await load(eventId, campaignId);
    const recipients = new Map(current.recipients.map((row) => [row.guestId, row]));
    // The caller supplies free slots after reservations. This quote already owns its slots.
    const reserved = prior?.jobs.filter((job) => job.quoteId === quote.quoteId).length ?? 0;
    const available = current.remainingMessages;
    const checks =
      reserved && Number.isSafeInteger(available) && available >= 0
        ? { ...current, remainingMessages: available + reserved }
        : current;
    const planned = planCampaignDispatch(prior, quote, confirmation, checks, nowMs);
    if (planned.queue === prior) return { ...planned, messages: [] };

    // These checks bind the worker's snapshot to locked rows in the database.
    // Treat transient digests as sensitive. Never log request bodies.
    const committed = await call("commit_campaign_batch", {
      _actor_id: internalId(actorId),
      _capacity_id: internalId(capacityId),
      _claim: planned.claims.length > 0,
      _quote: {
        eventId,
        campaignId,
        draftVersion: quote.draftVersion,
        senderSource: quote.senderSource,
        senderId: internalId(quote.senderId),
        quoteId: internalId(quote.quoteId),
        scheduledAtMs: quote.scheduledAtMs,
        expiresAtMs: quote.expiresAtMs,
        totalMinor: quote.totalMinor,
        currency: quote.currency,
        confirmation: confirmation && {
          confirmed: confirmation.confirmed,
          quoteId: confirmation.quoteId,
          recipientCount: confirmation.recipientCount,
          totalMinor: confirmation.totalMinor,
          currency: confirmation.currency,
        },
        originDigest: await fieldDigest(publicOrigin),
        templateDigest: await fieldDigest(current.template),
        coupleDigest: await fieldDigest(current.variables.coupleNames),
        venueDigest: await fieldDigest(current.variables.venueName),
        dateDigest: await fieldDigest(current.variables.weddingDate),
        targets: await Promise.all(
          quote.targets.map(async ({ guestId, revision, attempt, issueOnClaim = false }) => {
            const recipient = recipients.get(guestId);
            if (!recipient?.phone) throw new Error("Missing campaign destination");
            const token = issueOnClaim ? null : rsvpToken(publicOrigin, recipient.rsvpLink?.url);
            return {
              guestId: internalId(guestId),
              revision: internalId(revision),
              attempt,
              issueOnClaim,
              linkDigest: token === null ? null : await fieldDigest(token),
              phoneDigest: await fieldDigest(recipient.phone),
              nameDigest:
                current.template.includes("$שם_פרטי") && recipient.firstName
                  ? await fieldDigest(recipient.firstName)
                  : null,
            };
          }),
        ),
      },
    });
    if (
      !committed ||
      typeof committed !== "object" ||
      !("committed" in committed) ||
      typeof committed.committed !== "boolean" ||
      !("links" in committed) ||
      !Array.isArray(committed.links)
    )
      throw new Error("Invalid campaign commit result");
    if (committed.committed) {
      const messages = outboundMessages(
        publicOrigin,
        planned.claims,
        current,
        committed.links,
        nowMs,
      );
      return { ...planned, messages };
    }
    if (committed.links.length) throw new Error("Unexpected campaign link issue");
    const winner = await load(eventId, campaignId);
    if (!winner) throw new Error("Committed campaign unavailable");
    return { queue: winner, claims: [], messages: [] };
  }

  /**
   * Resume an already approved reservation. Rebuild its scope and price only from
   * committed rows. Sender eligibility, content, consent and quota are checked
   * again from fresh server inputs. A pending-list cursor alone is not approval.
   */
  async function resume(pendingBatch: PendingBatch, current: CampaignChecks, nowMs: number) {
    const { eventId, campaignId, actorId, capacityId, quoteId, scheduledAtMs, expiresAtMs } =
      pendingBatch;
    const queue = await load(eventId, campaignId);
    if (!queue || queue.cancelled) return null;
    const jobs = queue.jobs.filter((job) => job.quoteId === quoteId);
    const first = jobs[0];
    if (!first || jobs.some((job) => job.claimed || job.status !== "queued")) return null;
    if (first.scheduledAtMs !== scheduledAtMs || first.expiresAtMs !== expiresAtMs)
      throw new Error("Campaign schedule changed");
    if (nowMs < scheduledAtMs) return null;
    const quote: CampaignQuote = {
      eventId,
      campaignId,
      quoteId,
      scheduledAtMs,
      expiresAtMs,
      draftVersion: queue.draftVersion,
      senderSource: queue.senderSource,
      senderId: queue.senderId,
      currency: first.currency,
      totalMinor: first.totalMinor,
      targets: jobs.map(({ guestId, revision, attempt, issueOnClaim }) => ({
        guestId,
        revision,
        attempt,
        issueOnClaim,
      })),
    };
    return plan(actorId, capacityId, quote, pendingBatch.confirmation, current, nowMs);
  }

  async function transition(
    eventId: string,
    campaignId: string,
    apply: (queue: CampaignQueue) => CampaignQueue,
  ) {
    const queue = await load(eventId, campaignId);
    if (!queue) return false;
    // Both reducers replace only the affected attempt, preserving old attempts and their order.
    const changed = apply(queue).jobs.find((job, index) => job !== queue.jobs[index]);
    if (!changed) return false;
    return write("transition_campaign_attempt", {
      ...scope(eventId, campaignId),
      _guest_id: changed.guestId,
      _attempt: changed.attempt,
      _status: changed.status,
      _provider_id: changed.providerMessageId,
    });
  }

  async function pending(
    limit = 50,
    after?: Pick<PendingBatch, "quoteId" | "scheduledAtMs">,
  ): Promise<PendingBatch[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid batch limit");
    if (after && !Number.isSafeInteger(after.scheduledAtMs)) throw new Error("Invalid cursor");
    const rows = await call("list_pending_campaign_batches", {
      _limit: limit,
      _after_ms: after?.scheduledAtMs ?? null,
      _after_quote: after ? internalId(after.quoteId) : null,
    });
    if (!Array.isArray(rows)) throw new Error("Invalid campaign schedule");
    return rows.map((row: PendingBatch) => {
      if (
        !Number.isSafeInteger(row?.scheduledAtMs) ||
        !Number.isSafeInteger(row.expiresAtMs) ||
        row.confirmation?.confirmed !== true ||
        row.confirmation.quoteId !== row.quoteId
      )
        throw new Error("Invalid pending batch");
      return {
        eventId: internalId(row.eventId),
        campaignId: internalId(row.campaignId),
        actorId: internalId(row.actorId),
        capacityId: internalId(row.capacityId),
        quoteId: internalId(row.quoteId),
        scheduledAtMs: row.scheduledAtMs,
        expiresAtMs: row.expiresAtMs,
        confirmation: row.confirmation,
      };
    });
  }

  return {
    load,
    plan,
    resume,
    pending,
    async expire(limit = 50) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid batch limit");
      const count = await call("expire_campaign_batches", { _limit: limit });
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > limit)
        throw new Error("Invalid campaign expiry result");
      return count;
    },
    cancel(eventId: string, campaignId: string) {
      return write("cancel_campaign_queue", scope(eventId, campaignId));
    },
    submission(
      eventId: string,
      campaignId: string,
      key: string,
      result: Parameters<typeof recordCampaignSubmission>[2],
    ) {
      return transition(eventId, campaignId, (queue) =>
        recordCampaignSubmission(queue, key, result),
      );
    },
    receipt(
      eventId: string,
      campaignId: string,
      receipt: Parameters<typeof applyCampaignReceipt>[1],
    ) {
      return transition(eventId, campaignId, (queue) => applyCampaignReceipt(queue, receipt));
    },
  };
}
