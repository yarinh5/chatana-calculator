import { invitationOriginIssue } from "../../../src/lib/invitation-origin.ts";
import {
  reviewedSelection,
  previewDigest,
  validCampaignHistory,
  validDeliveryDetails,
  validPreviousInvitations,
} from "../../../src/lib/campaign-review.ts";
import {
  campaignTemplateTokens,
  prepareSelectedCampaignPreview,
} from "../../../src/lib/rsvp-campaign.ts";
import {
  applyCampaignReceipt,
  planCampaignDispatch,
  recordCampaignSubmission,
  summarizeCampaignQueue,
  validProviderMessageId,
  type CampaignChecks,
  type CampaignConfirmation,
  type CampaignJob,
  type CampaignQueue,
  type CampaignQuote,
} from "./rsvp-campaign-queue.ts";

export type VerifiedCampaignStatus = Pick<
  Parameters<typeof applyCampaignReceipt>[1],
  "senderId" | "providerMessageId" | "status"
>;

type RpcResult = PromiseLike<{ data: unknown; error: unknown }>;
type ServiceClient = {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): RpcResult & {
    abortSignal?(signal: AbortSignal): RpcResult;
  };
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

type PendingInputs = PendingBatch &
  Pick<
    CampaignChecks,
    "draftVersion" | "senderSource" | "senderId" | "remainingMessages" | "template" | "variables"
  > & {
    recipients: {
      guestId: string;
      revision: string;
      firstName: string | null;
      phone: string;
      linkId: string | null;
      expiresAtMs: number | null;
    }[];
  };

type DraftScope = Pick<PendingBatch, "eventId" | "actorId"> & { draftVersion: number };

type DraftInputs = DraftScope &
  Pick<CampaignChecks, "senderSource" | "template" | "variables"> & {
    scheduledAtMs: number;
    eventWeddingDate: string | null;
    audienceDigest: string;
    recipients: (Omit<PendingInputs["recipients"][number], "revision"> & {
      fullName: string;
      groupSize: number;
    })[];
  };

type OfferTerms = Pick<
  CampaignQuote,
  "quoteId" | "senderId" | "expiresAtMs" | "totalMinor" | "currency"
> & {
  capacityId: string;
};

type StoredOffer = OfferTerms & {
  campaignId: string;
  originDigest: string;
  recipientCount: number;
  remainingMessages: number;
};

/** Trusted pricing adapter, not a browser-supplied quote. No default price or sender. */
export type CampaignPricingPolicy = {
  quote(
    request: DraftScope &
      Pick<DraftInputs, "senderSource" | "template" | "variables" | "scheduledAtMs"> & {
        guestIds: readonly string[];
      },
    signal?: AbortSignal,
  ): Promise<OfferTerms>;
};

function draftArgs({ actorId, eventId, draftVersion }: DraftScope) {
  if (!Number.isSafeInteger(draftVersion) || draftVersion < 1) throw Error("Invalid draft version");
  return {
    _actor_id: internalId(actorId),
    _event_id: internalId(eventId),
    _draft_version: draftVersion,
  };
}

function messageVariables(variables: CampaignChecks["variables"]) {
  return { ...variables, weddingDate: variables.weddingDate.split("-").reverse().join("/") };
}

/** Server-side dependencies only. No default sender, consent or stored bearer tokens. */
export type CampaignWorkerPolicy = {
  // Independently recheck sender, template and consent for this recipient.
  // Return the currently authorized normalized phone, or null to deny.
  authorizedPhone(
    request: Pick<
      PendingInputs,
      | "actorId"
      | "eventId"
      | "campaignId"
      | "draftVersion"
      | "senderSource"
      | "senderId"
      | "quoteId"
    > & { guestId: string },
  ): Promise<string | null>;
  verify(
    request: Pick<
      PendingInputs,
      | "eventId"
      | "campaignId"
      | "actorId"
      | "quoteId"
      | "senderId"
      | "senderSource"
      | "draftVersion"
      | "template"
    > & {
      guestIds: readonly string[];
      scheduledAtMs: number;
      expiresAtMs: number;
      totalMinor: number;
      currency: string;
      variables: CampaignChecks["variables"];
    },
    signal?: AbortSignal,
  ): Promise<{
    quoteId: string;
    senderId: string;
    canSend: boolean;
    senderReady: boolean;
    templateAllowed: boolean;
    consents: readonly { guestId: string; consentedPhone: string | null }[];
  }>;
  // Check availability by identifier only. URLs are resolved after approval and consent.
  canResolveLinks?(
    request: { eventId: string; links: readonly { guestId: string; linkId: string }[] },
    signal?: AbortSignal,
  ): Promise<boolean>;
  resolveLink?(
    request: {
      eventId: string;
      guestId: string;
      linkId: string;
    },
    signal?: AbortSignal,
  ): Promise<string | null>;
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
  const linkExpiry = new Map(
    current.recipients.map((row) => [row.guestId, row.rsvpLink?.expiresAtMs]),
  );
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
    linkExpiry.set(link.guestId, link.expiresAtMs);
  }
  if (missing.size) throw new Error("Incomplete campaign link issue");
  if (!claims.length) return [];
  const previews = new Map(
    prepareSelectedCampaignPreview(
      current.recipients.map((row) => {
        const url = issued.get(row.guestId);
        return url ? { ...row, rsvpLink: { issuedForGuestId: row.guestId, url } } : row;
      }),
      current.template,
      current.variables,
      { includeParameters: true },
    ).map((row) => [row.guestId, row]),
  );
  return claims.map((job) => {
    const row = previews.get(job.guestId);
    const linkExpiresAtMs = linkExpiry.get(job.guestId);
    if (!linkExpiresAtMs || !Number.isSafeInteger(linkExpiresAtMs))
      throw new Error("Invalid link expiry");
    if (!row?.message || !row.normalizedPhone || !row.parameters?.length)
      throw new Error("Invalid outbound message");
    return {
      key: job.key,
      linkExpiresAtMs,
      guestId: job.guestId,
      senderId: current.senderId,
      phone: row.normalizedPhone,
      body: row.message,
      template: current.template,
      parameters: row.parameters,
    };
  });
}

type TemplateScope = Readonly<
  Pick<CampaignQuote, "senderId" | "senderSource" | "quoteId"> & { template: string }
>;
export type CampaignTemplateCheck = (scope: TemplateScope) => boolean | "sender_unavailable";
type PolicyLimits = {
  timeoutMs: number;
  concurrency?: number;
  signal?: AbortSignal;
  canPrepareTemplate?: CampaignTemplateCheck;
};

export class CampaignOfferChanged extends Error {}

export class CampaignQuoteBlocked extends Error {
  readonly reason:
    | "campaign_links_unavailable"
    | "campaign_draft_reserved"
    | "campaign_template_unavailable"
    | "campaign_sender_unavailable";

  constructor(reason: CampaignQuoteBlocked["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

// Generic test transports may have no external registry. WhatsApp checks the
// approved binding independently of the eligibility service's template flag.
function requireTemplate(check: CampaignTemplateCheck | undefined, scope: TemplateScope) {
  if (!check) return;
  const ready = check(scope);
  if (ready === "sender_unavailable") throw new CampaignQuoteBlocked("campaign_sender_unavailable");
  if (ready !== true) throw new CampaignQuoteBlocked("campaign_template_unavailable");
}

// Bound one dependency at a time. Racing an entire workflow would let a late
// result continue to a claim or a send after the worker moved on.
async function waitForStep<T>(
  limits: PolicyLimits | undefined,
  expiresAtMs: number,
  lookup: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const remaining = expiresAtMs - Date.now();
  if (remaining <= 0) throw Error("Campaign check expired");
  if (!limits) return lookup();
  const { signal, timeoutMs } = limits;
  if (signal?.aborted) throw Error("Campaign stopped before claim");
  const controller = new AbortController();
  let stop!: () => void;
  const deadline = new Promise<never>((_, reject) => {
    stop = () => {
      reject(Error("Campaign check interrupted"));
      controller.abort();
    };
  });
  const timer = setTimeout(stop, Math.min(timeoutMs, remaining));
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([deadline, lookup(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

// Keep the server callback narrowly scoped. It must obtain fresh consent for the
// approved sender independently of the destination we read from guest records.
async function workerChecks(
  inputs: PendingInputs,
  policy: CampaignWorkerPolicy,
  publicOrigin: string,
  limits?: PolicyLimits,
): Promise<CampaignChecks | null> {
  const {
    eventId,
    campaignId,
    actorId,
    quoteId,
    senderId,
    senderSource,
    draftVersion,
    template,
    variables,
  } = inputs;
  const concurrency = limits?.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw Error("Invalid link lookup concurrency");
  // No link may expire before the whole approval is ready. Only existing
  // links need a lookup. New ones are issued inside the atomic claim.
  let validUntil = inputs.expiresAtMs;
  const existing: { index: number; guestId: string; linkId: string; expiresAtMs: number }[] = [];
  for (const [index, row] of inputs.recipients.entries()) {
    if (row.linkId === null) continue;
    if (!row.expiresAtMs) throw new Error("Missing original RSVP link");
    validUntil = Math.min(validUntil, row.expiresAtMs);
    existing.push({
      index,
      guestId: row.guestId,
      linkId: internalId(row.linkId),
      expiresAtMs: row.expiresAtMs,
    });
  }
  if (!Number.isSafeInteger(validUntil) || validUntil <= inputs.scheduledAtMs)
    throw Error("Invalid campaign expiry");
  const guestIds = inputs.recipients.map((row) => internalId(row.guestId));
  const scope = { eventId, campaignId, draftVersion, senderId: internalId(senderId), senderSource };
  const decision = await waitForStep(limits, validUntil, async (signal) =>
    policy.verify(
      {
        ...scope,
        actorId,
        quoteId,
        template,
        guestIds,
        scheduledAtMs: inputs.scheduledAtMs,
        expiresAtMs: inputs.expiresAtMs,
        totalMinor: inputs.confirmation.totalMinor,
        currency: inputs.confirmation.currency,
        variables: messageVariables(variables),
      },
      signal,
    ),
  );
  if (decision.quoteId !== quoteId || decision.senderId !== senderId || decision.canSend !== true)
    throw new Error("Invalid campaign decision");
  // Only an explicit, correctly scoped refusal can be shown as a disconnected
  // sender. Exceptions and malformed policy responses remain indeterminate.
  if (decision.senderReady === false) return null;
  if (
    decision.senderReady !== true ||
    decision.templateAllowed !== true ||
    !Array.isArray(decision.consents) ||
    decision.consents.length !== inputs.recipients.length
  )
    throw new Error("Invalid campaign decision");
  const phones = new Map(
    decision.consents.map((row) => [internalId(row.guestId), row.consentedPhone]),
  );
  if (phones.size !== inputs.recipients.length) throw new Error("Duplicate campaign consent");

  const recipients: CampaignChecks["recipients"][number][] = inputs.recipients.map((row) => {
    const { guestId, phone, firstName } = row;
    const consentedPhone = phones.get(guestId);
    if (!consentedPhone) throw new Error("Missing campaign consent");
    return {
      eventId,
      guestId,
      revision: internalId(row.revision),
      firstName,
      phone,
      consentedPhone,
      rsvpLink: null,
    };
  });
  if (existing.length) {
    if (!policy.resolveLink) throw new Error("Missing original RSVP link");
    const resolveLink = policy.resolveLink.bind(policy);
    const stop = new AbortController();
    const signal = limits?.signal ? AbortSignal.any([limits.signal, stop.signal]) : stop.signal;
    const lookupLimits = limits && { ...limits, signal };
    let next = 0;
    async function resolveLinks() {
      try {
        while (next < existing.length && !signal.aborted) {
          const { index, guestId, linkId, expiresAtMs } = existing[next++];
          const url = await waitForStep(lookupLimits, validUntil, async (lookupSignal) =>
            resolveLink({ eventId, guestId, linkId }, lookupSignal),
          );
          if (!url) throw new Error("Missing original RSVP link");
          rsvpToken(publicOrigin, url);
          // Complete by original index even when later lookups finish first.
          recipients[index].rsvpLink = {
            eventId,
            issuedForGuestId: guestId,
            active: true,
            expiresAtMs,
            url,
          };
        }
      } catch (error) {
        stop.abort();
        throw error;
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, existing.length) }, resolveLinks));
  }
  if (limits?.signal?.aborted || Date.now() >= validUntil)
    throw Error("Campaign stopped before claim");
  return {
    ...scope,
    template,
    remainingMessages: inputs.remainingMessages,
    variables: messageVariables(variables),
    canSend: decision.canSend,
    senderReady: decision.senderReady,
    templateAllowed: decision.templateAllowed,
    recipients,
  };
}

/** Server only. Origin, actor, quote, recipient checks and receipt verification are trusted inputs. */
export function createCampaignStore(
  serviceClient: ServiceClient,
  publicOrigin: string,
  rpcTimeoutMs = 15_000,
) {
  if (invitationOriginIssue(publicOrigin))
    throw new Error("Canonical HTTPS campaign origin required");

  if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs < 1 || rpcTimeoutMs > 2_147_483_647)
    throw Error("Invalid campaign storage timeout");

  async function call(name: string, args: Record<string, unknown>, shutdown?: AbortSignal) {
    let error: unknown;
    try {
      // Only interrupt polling and pre-claim reads on shutdown. A write already
      // in flight may still commit, including the binding of a provider receipt.
      const response = await waitForStep(
        { timeoutMs: rpcTimeoutMs, signal: shutdown },
        Date.now() + rpcTimeoutMs,
        async (deadline) => {
          const request = serviceClient.rpc(name, args);
          return shutdown && deadline && request.abortSignal
            ? request.abortSignal(deadline)
            : request;
        },
      );
      if (response.error === null && response.data !== undefined) return response.data;
      error = response.data === null ? response.error : null;
    } catch {
      // Transport errors can contain request data. Never retry an ambiguous commit here.
    }
    const failure = `Campaign storage failed: ${name}`;
    if (error && typeof error === "object" && "code" in error && "message" in error) {
      const { code, message } = error;
      const read = name === "read_campaign_draft_inputs";
      if (
        (read || name === "save_campaign_offer") &&
        code === "PT409" &&
        message === "CAMPAIGN_DRAFT_ALREADY_RESERVED"
      )
        throw new CampaignQuoteBlocked("campaign_draft_reserved");

      // Only explicit SQL refusals of a quoted selection can allow repricing.
      const confirming = read && typeof args._quote_id === "string";
      const commit = name === "commit_campaign_batch";
      if (
        ((confirming || commit) &&
          code === "PT409" &&
          (message === "CAMPAIGN_OFFER_CHANGED" || message === "CAMPAIGN_INCOMPLETE_SELECTION")) ||
        (commit && code === "22023" && message === "CAMPAIGN_TARGET_MISMATCH")
      )
        throw new CampaignOfferChanged(failure);
    }
    throw new Error(failure);
  }

  async function write(name: string, args: Record<string, unknown>) {
    const value = await call(name, args);
    if (typeof value !== "boolean") throw new Error("Invalid campaign write response");
    return value;
  }

  async function load(eventId: string, campaignId: string, signal?: AbortSignal) {
    const data = await call("read_campaign_queue", scope(eventId, campaignId), signal);
    return restoreQueue(data, eventId, campaignId);
  }

  // Both steps start with the authenticated server actor and a saved draft
  // version. The client never gets to submit recipients, sender IDs or prices.
  async function draftInputs(request: DraftScope, quoteId?: string, signal?: AbortSignal) {
    const inputs = (await call(
      "read_campaign_draft_inputs",
      {
        ...draftArgs(request),
        _quote_id: quoteId ?? null,
      },
      signal,
    )) as DraftInputs & { offer: StoredOffer | null };
    if (
      inputs?.eventId !== request.eventId ||
      inputs.actorId !== request.actorId ||
      inputs.draftVersion !== request.draftVersion ||
      !["central", "couple"].includes(inputs.senderSource) ||
      !Number.isSafeInteger(inputs.scheduledAtMs) ||
      !Array.isArray(inputs.recipients) ||
      !inputs.recipients.length ||
      !/^[a-f0-9]{64}$/.test(inputs.audienceDigest) ||
      (inputs.offer?.quoteId ?? undefined) !== quoteId
    )
      throw Error("Invalid campaign draft");
    return inputs;
  }

  async function quoteDraft(
    request: DraftScope,
    policy: CampaignPricingPolicy,
    expectedPreview?: string,
    preflight?: PolicyLimits & {
      source: Pick<CampaignWorkerPolicy, "canResolveLinks" | "resolveLink">;
    },
  ) {
    const { actorId, eventId, draftVersion } = request;
    const args = { actorId, eventId, draftVersion };
    const {
      senderSource,
      template,
      variables,
      scheduledAtMs,
      recipients,
      audienceDigest,
      eventWeddingDate,
    } = await draftInputs(args);
    const display = messageVariables(variables);
    const guestIds = recipients.map((r) => internalId(r.guestId));
    const previews = prepareSelectedCampaignPreview(
      recipients.map((r) => ({ ...r, rsvpLink: null })),
      template,
      display,
      { linkMode: "placeholder" },
    );
    if (
      !campaignTemplateTokens(template).includes("$קישור") ||
      previews.some((row) => row.problems.length) ||
      recipients.some(
        (r) => r.linkId !== null && (!r.expiresAtMs || r.expiresAtMs <= scheduledAtMs),
      )
    )
      throw Error("Campaign requires recipient or template review");

    if (expectedPreview !== undefined) {
      const dated = campaignTemplateTokens(template).includes("$תאריך_החתונה");
      if (dated && eventWeddingDate !== null && typeof eventWeddingDate !== "string")
        throw Error("Missing event date snapshot");
      const current = reviewedSelection(
        previews.map((row, i) => ({
          ...row,
          fullName: recipients[i].fullName,
          groupSize: recipients[i].groupSize,
        })),
        dated ? eventWeddingDate : undefined,
      );
      if ((await previewDigest(current)) !== expectedPreview)
        throw Error("Campaign preview changed");
    }
    const links = recipients.flatMap(({ guestId, linkId }) =>
      linkId === null ? [] : [{ guestId, linkId: internalId(linkId) }],
    );
    if (links.length) {
      const source = preflight?.source;
      if (
        !preflight ||
        typeof source?.resolveLink !== "function" ||
        typeof source.canResolveLinks !== "function"
      )
        throw new CampaignQuoteBlocked("campaign_links_unavailable");
      const check = source.canResolveLinks.bind(source);
      const available = await waitForStep(preflight, Date.now() + preflight.timeoutMs, (signal) =>
        check({ eventId, links }, signal),
      ).catch(() => false);
      if (available !== true || preflight.signal?.aborted)
        throw new CampaignQuoteBlocked("campaign_links_unavailable");
    }
    let terms: OfferTerms;
    try {
      // Bound the provider lookup itself. A late response must never resume the
      // pricing workflow or publish terms for a review the user already left.
      const limits = preflight ?? { timeoutMs: rpcTimeoutMs };
      terms = await waitForStep(limits, Date.now() + limits.timeoutMs, (signal) =>
        policy.quote(
          {
            ...args,
            senderSource,
            guestIds,
            scheduledAtMs,
            template,
            variables: display,
          },
          signal,
        ),
      );
    } catch {
      throw Error("Campaign pricing unavailable");
    }
    const { quoteId, senderId, capacityId, totalMinor, currency, expiresAtMs } = terms;
    if (
      !Number.isSafeInteger(totalMinor) ||
      totalMinor < 0 ||
      typeof currency !== "string" ||
      !/^[A-Z]{3}$/.test(currency) ||
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs <= Math.max(Date.now(), scheduledAtMs)
    ) {
      throw Error("Invalid campaign pricing");
    }
    const review = {
      quoteId: internalId(quoteId),
      recipientCount: recipients.length,
      senderSource,
      scheduledAtMs,
      expiresAtMs,
      totalMinor,
      currency,
      draftVersion,
    };
    const originDigest = await fieldDigest(publicOrigin);
    requireTemplate(preflight?.canPrepareTemplate, {
      senderId: internalId(senderId),
      senderSource,
      quoteId: review.quoteId,
      template,
    });
    if (preflight?.signal?.aborted) throw Error("Campaign pricing unavailable");
    const saved = await write("save_campaign_offer", {
      ...draftArgs(args),
      _offer: {
        ...review,
        senderId: internalId(senderId),
        capacityId: internalId(capacityId),
        originDigest,
        audienceDigest,
      },
    });
    if (!saved) throw Error("Campaign pricing unavailable");
    return review;
  }

  /** Server only. The result contains personal messages for the winning worker. */
  async function confirmDraft(
    request: DraftScope,
    approval: CampaignConfirmation | null,
    policy: CampaignWorkerPolicy,
    limits?: PolicyLimits,
  ) {
    if (approval?.confirmed !== true) throw Error("Campaign confirmation required");
    const { quoteId, recipientCount, currency, totalMinor } = approval;
    const confirmation = {
      confirmed: true,
      quoteId: internalId(quoteId),
      recipientCount,
      currency,
      totalMinor,
    };
    const { actorId, eventId, draftVersion } = request;
    const { senderSource, scheduledAtMs, template, variables, recipients, offer } =
      await draftInputs({ actorId, eventId, draftVersion }, confirmation.quoteId, limits?.signal);
    if (
      !offer ||
      offer.recipientCount !== recipientCount ||
      recipients.length !== recipientCount ||
      offer.totalMinor !== totalMinor ||
      offer.currency !== currency ||
      offer.originDigest !== (await fieldDigest(publicOrigin)) ||
      offer.expiresAtMs <= Date.now()
    )
      throw Error("Campaign confirmation changed");
    const { capacityId, campaignId, senderId, expiresAtMs, remainingMessages } = offer;
    const scope = { eventId, campaignId, draftVersion, senderSource, senderId };
    const people = recipients.map((row) => ({ ...row, revision: crypto.randomUUID() }));
    const quote: CampaignQuote = {
      ...scope,
      quoteId,
      scheduledAtMs,
      expiresAtMs,
      totalMinor,
      currency,
      targets: people.map(({ guestId, revision, linkId }) => ({
        guestId,
        revision,
        attempt: 1,
        issueOnClaim: linkId === null,
      })),
    };
    let checks: CampaignChecks | null;
    try {
      checks = await workerChecks(
        {
          ...scope,
          actorId,
          capacityId,
          quoteId,
          scheduledAtMs,
          expiresAtMs,
          confirmation,
          remainingMessages,
          template,
          variables,
          recipients: people,
        },
        policy,
        publicOrigin,
        limits,
      );
    } catch {
      throw Error("Campaign eligibility verification failed");
    }
    if (checks === null) throw new CampaignQuoteBlocked("campaign_sender_unavailable");
    return plan(
      actorId,
      capacityId,
      quote,
      confirmation,
      checks,
      Date.now(),
      limits?.signal,
      limits?.canPrepareTemplate,
    );
  }

  // A response lost after claiming work must never lead to a second claim.
  // Only the original actor with current RSVP access can look up this summary.
  async function draftStatus(request: DraftScope, quoteId: string) {
    const { eventId, actorId, draftVersion } = request;
    const campaign = await call("find_campaign_approval", {
      ...draftArgs({ eventId, actorId, draftVersion }),
      _quote_id: internalId(quoteId),
    });
    if (campaign === null) return null;
    const queue = await load(eventId, internalId(campaign as string));
    const jobs = queue?.jobs.filter((job) => job.quoteId === quoteId);
    if (!queue || queue.draftVersion !== draftVersion || !jobs?.length)
      throw Error("Campaign approval unavailable");
    return {
      cancelled: queue.cancelled,
      // The totals and the cancellation boundary belong to the entire campaign.
      // A later retry reservation cannot undo an earlier claim.
      claimed: queue.jobs.some((job) => job.claimed),
      scheduledAtMs: jobs[0].scheduledAtMs,
      ...summarizeCampaignQueue(queue),
    };
  }

  async function plan(
    actorId: string,
    capacityId: string,
    quote: CampaignQuote,
    confirmation: CampaignConfirmation | null,
    current: CampaignChecks,
    nowMs: number,
    signal?: AbortSignal,
    canPrepareTemplate?: CampaignTemplateCheck,
  ) {
    // Keep the exact approval and recipient snapshot stable across the database calls.
    ({ quote, current, confirmation } = structuredClone({ quote, current, confirmation }));
    const { eventId, campaignId } = quote;
    const prior = await load(eventId, campaignId, signal);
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
    const args = {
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
    };
    // The sender's template may have changed since pricing or scheduling.
    // Check after asynchronous lookups, before reserving quota or issuing links.
    requireTemplate(canPrepareTemplate, {
      senderId: quote.senderId,
      senderSource: quote.senderSource,
      quoteId: quote.quoteId,
      template: current.template,
    });
    // Shutdown cannot withdraw an in-flight claim. If its acknowledgement times
    // out, only database discovery can establish whether it is still pending.
    const beforeCommit = Date.now();
    if (
      signal?.aborted ||
      quote.expiresAtMs <= beforeCommit ||
      current.recipients.some((row) => row.rsvpLink && row.rsvpLink.expiresAtMs <= beforeCommit)
    )
      throw Error("Campaign stopped before claim");
    const committed = await call("commit_campaign_batch", args);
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
    const winner = await load(eventId, campaignId, signal);
    if (!winner) throw new Error("Committed campaign unavailable");
    return { queue: winner, claims: [], messages: [] };
  }

  /**
   * Resume an already approved reservation. Rebuild its scope and price only from
   * committed rows. Sender eligibility, content, consent and quota are checked
   * again from fresh server inputs. A pending-list cursor alone is not approval.
   */
  async function resume(
    pendingBatch: PendingBatch,
    current: CampaignChecks,
    nowMs: number,
    signal?: AbortSignal,
    canPrepareTemplate?: CampaignTemplateCheck,
  ) {
    const { eventId, campaignId, actorId, capacityId, quoteId, scheduledAtMs, expiresAtMs } =
      pendingBatch;
    const queue = await load(eventId, campaignId, signal);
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
    return plan(
      actorId,
      capacityId,
      quote,
      pendingBatch.confirmation,
      current,
      nowMs,
      signal,
      canPrepareTemplate,
    );
  }

  // A restarted process only needs the schedule cursor. Never reuse the initial
  // preview as a live audience or rely on caller-supplied eligibility flags.
  async function resumePending(
    cursor: PendingBatch,
    policy: CampaignWorkerPolicy,
    nowMs: number,
    limits?: PolicyLimits,
  ) {
    const batch = structuredClone(cursor);
    const inputs = (await call(
      "read_pending_campaign_inputs",
      {
        ...scope(batch.eventId, batch.campaignId),
        _quote_id: internalId(batch.quoteId),
      },
      limits?.signal,
    )) as PendingInputs | null;
    if (inputs === null) return null;
    if (
      inputs.eventId !== batch.eventId ||
      inputs.campaignId !== batch.campaignId ||
      inputs.quoteId !== batch.quoteId ||
      inputs.actorId !== batch.actorId ||
      inputs.capacityId !== batch.capacityId ||
      inputs.scheduledAtMs !== batch.scheduledAtMs ||
      inputs.expiresAtMs !== batch.expiresAtMs ||
      inputs.confirmation?.confirmed !== true ||
      batch.confirmation?.confirmed !== true ||
      inputs.confirmation.quoteId !== batch.quoteId ||
      batch.confirmation.quoteId !== batch.quoteId ||
      inputs.confirmation.recipientCount !== batch.confirmation.recipientCount ||
      inputs.confirmation.totalMinor !== batch.confirmation.totalMinor ||
      inputs.confirmation.currency !== batch.confirmation.currency ||
      !Array.isArray(inputs.recipients) ||
      !inputs.recipients.length ||
      inputs.recipients.length !== inputs.confirmation.recipientCount
    )
      throw new Error("Campaign reservation changed");
    if (nowMs < batch.scheduledAtMs) return null;
    if (!Number.isSafeInteger(nowMs) || nowMs >= batch.expiresAtMs)
      throw new Error("Invalid schedule or expired quote");

    let current: CampaignChecks | null;
    try {
      current = await workerChecks(inputs, policy, publicOrigin, limits);
    } catch {
      // Provider-side failures may include contact data or personal URLs.
      throw new Error("Campaign eligibility verification failed");
    }
    if (current === null) throw new CampaignQuoteBlocked("campaign_sender_unavailable");
    // Recheck the exact audience, links, authorization and approval at commit
    // time under lock, including changes that happened while verifying consent.
    return resume(
      batch,
      current,
      Math.max(nowMs, Date.now()),
      limits?.signal,
      limits?.canPrepareTemplate,
    );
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
    signal?: AbortSignal,
  ): Promise<PendingBatch[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid batch limit");
    if (after && !Number.isSafeInteger(after.scheduledAtMs)) throw new Error("Invalid cursor");
    const rows = await call(
      "list_pending_campaign_batches",
      {
        _limit: limit,
        _after_ms: after?.scheduledAtMs ?? null,
        _after_quote: after ? internalId(after.quoteId) : null,
      },
      signal,
    );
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
    quoteDraft,
    confirmDraft,
    draftStatus,
    async deliveryDetails(request: DraftScope, quoteId: string) {
      const result = await call("list_campaign_delivery_details", {
        ...draftArgs(request),
        _quote_id: internalId(quoteId),
      });
      if (!validDeliveryDetails(result)) throw Error("Campaign delivery details unavailable");
      return result;
    },
    async previousInvitations({ actorId, eventId }: Pick<DraftScope, "actorId" | "eventId">) {
      const result = await call("list_campaign_previous_invitations", {
        _actor_id: internalId(actorId),
        _event_id: internalId(eventId),
      });
      if (!validPreviousInvitations(result)) throw Error("Campaign selection unavailable");
      return result;
    },
    async history({ actorId, eventId }: Pick<DraftScope, "actorId" | "eventId">) {
      const result = await call("list_campaign_approvals", {
        _actor_id: internalId(actorId),
        _event_id: internalId(eventId),
      });
      if (!validCampaignHistory(result)) throw Error("Campaign history unavailable");
      return result;
    },
    cancelApproval(request: DraftScope, quoteId: string) {
      return write("cancel_campaign_approval", {
        ...draftArgs(request),
        _quote_id: internalId(quoteId),
      });
    },
    plan,
    resume,
    resumePending,
    pending,
    async expire(limit = 50, signal?: AbortSignal) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid batch limit");
      const count = await call("expire_campaign_batches", { _limit: limit }, signal);
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > limit)
        throw new Error("Invalid campaign expiry result");
      return count;
    },
    cancel(eventId: string, campaignId: string) {
      return write("cancel_campaign_queue", scope(eventId, campaignId));
    },
    async canSubmit(
      actorId: string,
      eventId: string,
      campaignId: string,
      job: Pick<CampaignJob, "guestId" | "attempt" | "quoteId" | "revision">,
    ) {
      return (
        (await call("can_submit_campaign_attempt", {
          ...scope(eventId, campaignId),
          _actor_id: internalId(actorId),
          _quote_id: internalId(job.quoteId),
          _guest_id: internalId(job.guestId),
          _attempt: job.attempt,
          _revision: internalId(job.revision),
        })) === true
      );
    },
    // The winning worker already holds the exact claim. The RPC locks this
    // attempt and checks the transition without reloading the entire campaign.
    async recordClaim(
      eventId: string,
      campaignId: string,
      claim: Pick<CampaignJob, "guestId" | "attempt">,
      result: { kind: "accepted"; providerMessageId: string } | { kind: "rejected" },
    ) {
      if (!Number.isSafeInteger(claim.attempt) || claim.attempt < 1) return false;
      if (
        result.kind !== "rejected" &&
        (result.kind !== "accepted" || !validProviderMessageId(result.providerMessageId))
      )
        return false;
      return write("transition_campaign_attempt", {
        ...scope(eventId, campaignId),
        _guest_id: internalId(claim.guestId),
        _attempt: claim.attempt,
        _status: result.kind === "accepted" ? "queued" : "failed",
        _provider_id: result.kind === "accepted" ? result.providerMessageId : null,
      });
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
    // The webhook has no event or guest identifier. Resolve those from the
    // accepted provider ID and server-mapped sender inside the same transaction.
    receiveStatuses(rows: readonly VerifiedCampaignStatus[]) {
      return write("apply_campaign_delivery_receipts", {
        _receipts: rows.map(({ senderId, providerMessageId, status }) => ({
          senderId: internalId(senderId),
          providerMessageId,
          status,
        })),
      });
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
