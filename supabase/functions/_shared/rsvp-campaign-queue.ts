import {
  campaignTemplateTokens,
  prepareSelectedCampaignPreview,
  type CampaignVariables,
  type SelectedCampaignRecipient,
} from "../../../src/lib/rsvp-campaign.ts";
import {
  applyCampaignDeliveryEvent,
  type CampaignDeliveryState,
  type CampaignDeliveryStatus,
} from "../../../src/lib/rsvp-campaign-delivery.ts";

type Scope = {
  eventId: string;
  campaignId: string;
  draftVersion: number;
  senderSource: "central" | "couple";
  senderId: string;
};

type Target = {
  guestId: string;
  /** Opaque server revision of the recipient, destination and personalized content. */
  revision: string;
  attempt: number;
  /** Authorize the claiming transaction to issue a link only if none is active. */
  issueOnClaim?: boolean;
};

/** Immutable, server-issued quote for exactly these attempts, sender, draft and schedule. */
export type CampaignQuote = Scope & {
  quoteId: string;
  scheduledAtMs: number;
  expiresAtMs: number;
  totalMinor: number;
  currency: string;
  targets: readonly Target[];
};

export type CampaignConfirmation = {
  confirmed: boolean;
  quoteId: string;
  recipientCount: number;
  totalMinor: number;
  currency: string;
};

/** Fresh, server-resolved inputs only. Never deserialize these approvals from an HTTP request. */
export type CampaignChecks = Scope & {
  canSend: boolean;
  senderReady: boolean;
  templateAllowed: boolean;
  remainingMessages: number;
  template: string;
  variables: CampaignVariables;
  recipients: readonly (SelectedCampaignRecipient & {
    eventId: string;
    revision: string;
    /** Current consent for this sender, purpose and guest, in normalized phone format. */
    consentedPhone: string | null;
    rsvpLink: { eventId: string; active: boolean; expiresAtMs: number } | null;
  })[];
};

export type CampaignJob = Target &
  CampaignDeliveryState & {
    key: string;
    quoteId: string;
    scheduledAtMs: number;
    expiresAtMs: number;
    /** Approved total for the entire quote, not a per-recipient charge. */
    totalMinor: number;
    currency: string;
    claimed: boolean;
    providerMessageId: string | null;
  };

export type CampaignQueue = Scope & {
  cancelled: boolean;
  /** Append attempts in order so old provider IDs stay bound to their original attempt. */
  jobs: readonly CampaignJob[];
};

function sameScope(a: Scope, b: Scope) {
  return (
    a.eventId === b.eventId &&
    a.campaignId === b.campaignId &&
    a.draftVersion === b.draftVersion &&
    a.senderSource === b.senderSource &&
    a.senderId === b.senderId
  );
}

function checkBatch(
  quote: CampaignQuote,
  confirmation: CampaignConfirmation | null,
  current: CampaignChecks,
  nowMs: number,
) {
  const { targets, scheduledAtMs, expiresAtMs } = quote;
  if (
    !sameScope(quote, current) ||
    !quote.eventId.trim() ||
    !quote.campaignId.trim() ||
    !quote.senderId.trim() ||
    !["central", "couple"].includes(quote.senderSource) ||
    !Number.isSafeInteger(quote.draftVersion) ||
    quote.draftVersion < 1 ||
    current.canSend !== true ||
    current.senderReady !== true ||
    current.templateAllowed !== true
  )
    throw new Error("Campaign not authorized");
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(scheduledAtMs) ||
    scheduledAtMs < 0 ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= Math.max(nowMs, scheduledAtMs)
  )
    throw new Error("Invalid schedule or expired quote");
  if (
    !quote.quoteId.trim() ||
    !Number.isSafeInteger(quote.totalMinor) ||
    quote.totalMinor < 0 ||
    !/^[A-Z]{3}$/.test(quote.currency) ||
    confirmation?.confirmed !== true ||
    confirmation.quoteId !== quote.quoteId ||
    confirmation.totalMinor !== quote.totalMinor ||
    confirmation.currency !== quote.currency ||
    confirmation.recipientCount !== targets.length
  )
    throw new Error("Missing or mismatched campaign confirmation");
  if (
    !targets.length ||
    !Number.isSafeInteger(current.remainingMessages) ||
    current.remainingMessages < targets.length ||
    current.recipients.length !== targets.length
  )
    throw new Error("Invalid audience size or usage limit");
  if (!campaignTemplateTokens(current.template).includes("$קישור"))
    throw new Error("RSVP link required");

  // Validate all phones, names and variables together, including duplicates across
  // link modes. Check actual links separately against the approved target below.
  const preview = prepareSelectedCampaignPreview(
    current.recipients,
    current.template,
    current.variables,
    { linkMode: "placeholder" },
  );
  const byGuest = new Map(targets.map((target) => [target.guestId, target]));
  if (byGuest.size !== targets.length) throw new Error("Duplicate delivery target");
  const seenLinkPaths = new Set<string>();
  for (const [index, recipient] of current.recipients.entries()) {
    const target = byGuest.get(recipient.guestId);
    const link = recipient.rsvpLink;
    if (
      !target ||
      !target.guestId.trim() ||
      !target.revision.trim() ||
      target.revision !== recipient.revision ||
      recipient.eventId !== quote.eventId ||
      preview[index].problems.length ||
      preview[index].normalizedPhone !== recipient.consentedPhone ||
      (target.issueOnClaim !== undefined && typeof target.issueOnClaim !== "boolean")
    )
      throw new Error("Recipient, consent or RSVP link unavailable");
    if (target.issueOnClaim === true && link === null) continue;
    if (
      target.issueOnClaim === true ||
      !link ||
      link.issuedForGuestId !== recipient.guestId ||
      !link.url ||
      link.eventId !== quote.eventId ||
      link.active !== true ||
      !Number.isSafeInteger(link.expiresAtMs) ||
      link.expiresAtMs <= Math.max(nowMs, scheduledAtMs)
    )
      throw new Error("Recipient, consent or RSVP link unavailable");
    // A second URL with different tracking parameters still opens the same personal invitation.
    const path = new URL(link.url).pathname.replace(/\/+$/, "");
    if (seenLinkPaths.has(path)) throw new Error("Recipient RSVP link repeated");
    seenLinkPaths.add(path);
  }
  return byGuest;
}

/**
 * Run on approval and again at the scheduled time with fresh checks. The caller must atomically
 * persist the queue and reserve quota before using claims, with unique attempt keys in storage.
 * A timeout leaves the attempt claimed until reconciled. Only a definitive failure permits retry.
 */
export function planCampaignDispatch(
  queue: CampaignQueue | null,
  quote: CampaignQuote,
  confirmation: CampaignConfirmation | null,
  current: CampaignChecks,
  nowMs: number,
): { queue: CampaignQueue; claims: readonly CampaignJob[] } {
  const targets = checkBatch(quote, confirmation, current, nowMs);
  const { eventId, campaignId, draftVersion, senderSource, senderId, quoteId, scheduledAtMs } =
    quote;
  if (queue && !sameScope(queue, quote)) throw new Error("Campaign scope changed");
  if (queue?.cancelled) return { queue, claims: [] };
  const jobs = queue?.jobs ?? [];
  const previous = jobs.filter((job) => job.quoteId === quoteId);
  const due = scheduledAtMs <= nowMs;
  if (queue && previous.length) {
    if (previous.length !== targets.size) throw new Error("Scheduled batch changed");
    for (const job of previous) {
      const target = targets.get(job.guestId);
      if (
        !target ||
        target.attempt !== job.attempt ||
        target.revision !== job.revision ||
        (target.issueOnClaim ?? false) !==
          (job.issueOnClaim === undefined ? false : job.issueOnClaim) ||
        job.scheduledAtMs !== scheduledAtMs ||
        job.expiresAtMs !== quote.expiresAtMs ||
        job.totalMinor !== quote.totalMinor ||
        job.currency !== quote.currency
      )
        throw new Error("Scheduled batch changed");
      // Each approved target must match exactly one stored job, in any order.
      targets.delete(job.guestId);
    }
    if (!due || previous.some((job) => job.claimed)) return { queue, claims: [] };
    const claims = previous.map((job) => ({ ...job, claimed: true }));
    return {
      queue: { ...queue, jobs: [...jobs.filter((job) => job.quoteId !== quoteId), ...claims] },
      claims,
    };
  }

  const latest = new Map(jobs.map((job) => [job.guestId, job]));
  const batch = quote.targets.map(
    ({ guestId, revision, attempt, issueOnClaim = false }): CampaignJob => {
      const prior = latest.get(guestId);
      const retry = prior && applyCampaignDeliveryEvent(prior, { kind: "retry" });
      if (
        !Number.isSafeInteger(attempt) ||
        (queue
          ? !retry?.applied || retry.state.attempt !== attempt || prior?.revision !== revision
          : attempt !== 1)
      )
        throw new Error("Duplicate or invalid delivery attempt");
      return {
        guestId,
        revision,
        attempt,
        issueOnClaim,
        quoteId,
        scheduledAtMs,
        expiresAtMs: quote.expiresAtMs,
        totalMinor: quote.totalMinor,
        currency: quote.currency,
        key: JSON.stringify([eventId, campaignId, guestId, attempt]),
        status: "queued",
        claimed: due,
        providerMessageId: null,
      };
    },
  );
  return {
    queue: {
      eventId,
      campaignId,
      draftVersion,
      senderSource,
      senderId,
      cancelled: false,
      jobs: [...jobs, ...batch],
    },
    claims: due ? batch : [],
  };
}

export function cancelCampaign(queue: CampaignQueue): CampaignQueue {
  const jobs = queue.jobs.map((job) => {
    if (job.claimed) return job;
    return { ...job, ...applyCampaignDeliveryEvent(job, { kind: "cancel" }).state };
  });
  return { ...queue, jobs, cancelled: true };
}

export function validProviderMessageId(value: unknown): value is string {
  return typeof value === "string" && /^[^\s\p{Cc}]{1,512}$/u.test(value);
}

/** Provider acceptance only binds an ID. Delivery progress comes from verified receipts. */
export function recordCampaignSubmission(
  queue: CampaignQueue,
  key: string,
  result: { kind: "accepted"; providerMessageId: string } | { kind: "rejected" | "timeout" },
): CampaignQueue {
  const job = queue.jobs.find((row) => row.key === key);
  if (!job?.claimed || job.status !== "queued" || job.providerMessageId) return queue;
  if (result.kind !== "accepted" && result.kind !== "rejected") return queue;
  if (
    result.kind === "accepted" &&
    (!validProviderMessageId(result.providerMessageId) ||
      queue.jobs.some((row) => row.providerMessageId === result.providerMessageId))
  )
    throw new Error("Missing or reused provider message ID");
  const updated =
    result.kind === "accepted"
      ? { ...job, providerMessageId: result.providerMessageId }
      : {
          ...job,
          ...applyCampaignDeliveryEvent(job, { kind: "provider_failed", attempt: job.attempt })
            .state,
        };
  return { ...queue, jobs: queue.jobs.map((row) => (row === job ? updated : row)) };
}

/** The transport must verify the signature and replay window before passing a normalized receipt. */
export function applyCampaignReceipt(
  queue: CampaignQueue,
  receipt: {
    verified: boolean;
    senderId: string;
    providerMessageId: string;
    status: "sent" | "delivered" | "read" | "failed";
  },
): CampaignQueue {
  if (
    receipt.verified !== true ||
    receipt.senderId !== queue.senderId ||
    !receipt.providerMessageId ||
    !["sent", "delivered", "read", "failed"].includes(receipt.status)
  )
    return queue;
  const job = queue.jobs.find((row) => row.providerMessageId === receipt.providerMessageId);
  if (!job) return queue;
  const result = applyCampaignDeliveryEvent(job, {
    kind: `provider_${receipt.status}`,
    attempt: job.attempt,
  });
  if (!result.applied) return queue;
  return {
    ...queue,
    jobs: queue.jobs.map((row) => (row === job ? { ...row, ...result.state } : row)),
  };
}

export function summarizeCampaignQueue(queue: CampaignQueue) {
  const latest = new Map(queue.jobs.map((job) => [job.guestId, job]));
  const counts: Record<CampaignDeliveryStatus, number> = {
    queued: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    cancelled: 0,
  };
  const queuedBreakdown = { scheduled: 0, unconfirmed: 0, accepted: 0 };
  for (const job of latest.values()) {
    counts[job.status]++;
    if (job.status !== "queued") continue;
    if (!job.claimed) queuedBreakdown.scheduled++;
    else if (job.providerMessageId) queuedBreakdown.accepted++;
    else queuedBreakdown.unconfirmed++;
  }
  return { recipients: latest.size, attempts: queue.jobs.length, counts, queuedBreakdown };
}
