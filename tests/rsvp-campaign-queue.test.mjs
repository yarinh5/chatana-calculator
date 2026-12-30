import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyCampaignReceipt,
  cancelCampaign,
  planCampaignDispatch,
  recordCampaignSubmission,
  summarizeCampaignQueue,
} from "../supabase/functions/_shared/rsvp-campaign-queue.ts";

const due = Date.parse("2027-01-01T00:00:00Z");
const scope = {
  eventId: "wedding",
  campaignId: "invitation",
  draftVersion: 3,
  senderSource: "couple",
  senderId: "sender",
};

function fixture(size = 2, attempt = 1) {
  const recipients = Array.from({ length: size }, (_, i) => ({
    eventId: scope.eventId,
    guestId: `guest-${i}`,
    revision: `revision-${i}`,
    fullName: "Guest family",
    firstName: "דנה",
    phone: `050${1000000 + i}`,
    consentedPhone: `+97250${1000000 + i}`,
    rsvpStatus: "awaiting",
    rsvpLink: {
      eventId: scope.eventId,
      issuedForGuestId: `guest-${i}`,
      url: `https://example.test/rsvp/private-${i}`,
      active: true,
      expiresAtMs: due + 1000,
    },
  }));
  const current = {
    ...scope,
    recipients,
    canSend: true,
    senderReady: true,
    templateAllowed: true,
    remainingMessages: size,
    template: "שלום $שם_פרטי $קישור",
    variables: { venueName: "", coupleNames: "", weddingDate: "" },
  };
  const quote = {
    ...scope,
    quoteId: `quote-${attempt}`,
    scheduledAtMs: due,
    expiresAtMs: due + 1000,
    // Test-only input, no tariff or cost calculation in the planner.
    currency: "ILS",
    totalMinor: 123,
    targets: recipients.map(({ guestId, revision }) => ({ guestId, revision, attempt })),
  };
  const confirmation = {
    confirmed: true,
    quoteId: quote.quoteId,
    recipientCount: size,
    currency: quote.currency,
    totalMinor: quote.totalMinor,
  };
  return { current, quote, confirmation };
}

function plan({ current, quote, confirmation }, queue = null, now = due) {
  return planCampaignDispatch(queue, quote, confirmation, current, now);
}

function deferLink(input, index) {
  input.quote.targets[index].issueOnClaim = true;
  input.current.recipients[index].rsvpLink = null;
}

function accept(queue, index, providerMessageId) {
  return recordCampaignSubmission(queue, queue.jobs[index].key, {
    kind: "accepted",
    providerMessageId,
  });
}

function receipt(queue, providerMessageId, status, overrides) {
  return applyCampaignReceipt(queue, {
    senderId: scope.senderId,
    verified: true,
    providerMessageId,
    status,
    ...overrides,
  });
}

test("a scheduled bulk run creates claims exactly once and keeps personal content out of storage", () => {
  const input = fixture(100);
  const scheduled = plan(input, null, due - 10);
  assert.equal(scheduled.queue.jobs.length, 100);
  assert.equal(scheduled.claims.length, 0);
  assert.deepEqual(plan(input, scheduled.queue, due - 1), scheduled);
  assert.equal(accept(scheduled.queue, 0, "early"), scheduled.queue);
  input.current.recipients.reverse();
  const { queue, claims } = plan(input, scheduled.queue);
  assert.equal(claims.length, 100);
  assert.equal(new Set(claims.map((job) => job.key)).size, 100);
  assert.deepEqual(
    claims.map((job) => job.key),
    plan(input).claims.map((job) => job.key),
  );
  assert.equal(scheduled.queue.jobs[0].claimed, false);
  assert.deepEqual(plan(input, queue), { queue, claims: [] });
  assert.equal(summarizeCampaignQueue(queue).counts.queued, 100);
  assert.doesNotMatch(
    JSON.stringify(queue),
    /private-|example\.test|0501000|97250|דנה|Guest family|awaiting/,
  );
});

test("a mixed batch preserves the approved link mode per guest and is claimed only once", () => {
  const input = fixture(3);
  deferLink(input, 1);
  const scheduled = plan(input, null, due - 1);
  assert.equal(scheduled.claims.length, 0);
  assert.equal(scheduled.queue.jobs[1].issueOnClaim, true);
  assert.doesNotMatch(JSON.stringify(scheduled.queue), /private-|example\.test|קישור/);
  input.current.recipients.reverse();
  input.quote.targets[0].issueOnClaim = false;
  const claimed = plan(input, scheduled.queue);
  assert.equal(claimed.claims.length, 3);
  assert.deepEqual(
    claimed.claims.filter((job) => job.issueOnClaim).map((job) => job.guestId),
    ["guest-1"],
  );
  assert.deepEqual(plan(input, claimed.queue), { queue: claimed.queue, claims: [] });
});

test("only explicit issuance and a null link qualify for deferred creation", () => {
  const input = fixture(1);
  const target = input.quote.targets[0];
  for (const flag of [true, "true", 1, 0, null]) {
    target.issueOnClaim = flag;
    assert.throws(() => plan(input), /Recipient/);
  }
  input.current.recipients[0].rsvpLink = null;
  for (const flag of [false, undefined, "true", 1, 0, null]) {
    target.issueOnClaim = flag;
    assert.throws(() => plan(input), /Recipient/);
  }
  target.issueOnClaim = true;
  input.current.recipients[0].rsvpLink = undefined;
  assert.throws(() => plan(input), /Recipient/);
});

test("deferred creation cannot bypass audience, ownership or link checks in a mixed batch", () => {
  const input = fixture(3);
  deferLink(input, 0);
  const [deferred, first, second] = input.current.recipients;
  const scheduled = plan(input, null, due - 1).queue;
  for (const patch of [
    { consentedPhone: null },
    { firstName: null },
    { phone: first.phone, consentedPhone: first.consentedPhone },
    { rsvpLink: first.rsvpLink },
  ]) {
    const current = { ...input.current, recipients: [{ ...deferred, ...patch }, first, second] };
    assert.throws(() => plan({ ...input, current }, scheduled), /Recipient/);
  }
  for (const patch of [
    { issuedForGuestId: deferred.guestId },
    { url: first.rsvpLink.url },
    { url: "" },
    { active: false },
    { expiresAtMs: due },
  ]) {
    const last = { ...second, rsvpLink: { ...second.rsvpLink, ...patch } };
    const current = { ...input.current, recipients: [deferred, first, last] };
    assert.throws(() => plan({ ...input, current }, scheduled), /Recipient/);
  }
  assert.ok(scheduled.jobs.every((job) => !job.claimed));
});

test("the same quote cannot switch between pending issuance and an existing link", () => {
  const linked = fixture(1);
  const deferred = fixture(1);
  deferLink(deferred, 0);
  const pending = plan(deferred, null, due - 1).queue;
  const reserved = plan(linked, null, due - 1).queue;
  assert.throws(() => plan(linked, pending), /changed/);
  assert.throws(() => plan(deferred, reserved), /changed/);
  linked.quote.targets[0].issueOnClaim = false;
  reserved.jobs[0].issueOnClaim = null;
  assert.throws(() => plan(linked, reserved), /changed/);
  delete reserved.jobs[0].issueOnClaim;
  assert.equal(plan(linked, reserved).claims.length, 1);
});

test("a fresh retry records the link mode approved for that attempt", () => {
  const input = fixture(1);
  deferLink(input, 0);
  const initial = plan(input);
  const failed = recordCampaignSubmission(initial.queue, initial.claims[0].key, {
    kind: "rejected",
  });
  const retry = fixture(1, 2);
  deferLink(retry, 0);
  const next = plan(retry, failed);
  assert.equal(next.claims.length, 1);
  assert.equal(next.claims[0].issueOnClaim, true);
  assert.equal(next.claims[0].attempt, 2);
  assert.equal(plan(retry, next.queue).claims.length, 0);
});

test("cost, audience, schedule, permissions, usage and explicit approval must agree", () => {
  const input = fixture();
  assert.throws(() => plan({ ...input, confirmation: null }), /confirmation/);
  for (const patch of [
    { confirmed: false },
    { confirmed: "true" },
    { quoteId: "other" },
    { totalMinor: 0 },
    { currency: "USD" },
    { recipientCount: 1 },
  ]) {
    assert.throws(
      () => plan({ ...input, confirmation: { ...input.confirmation, ...patch } }),
      /confirmation/,
    );
  }
  for (const totalMinor of [null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () =>
        plan({
          ...input,
          quote: { ...input.quote, totalMinor },
          confirmation: { ...input.confirmation, totalMinor },
        }),
      /confirmation/,
    );
  }
  assert.throws(() => plan(fixture(0)), /audience/);
  assert.throws(() => plan(input, null, due + 1000), /expired/);
  assert.throws(() => plan(input, null, NaN), /schedule/);
  const scheduled = plan(input, null, due - 1).queue;
  for (const patch of [
    { eventId: "other" },
    { campaignId: "other" },
    { draftVersion: 4 },
    { senderSource: "central" },
    { senderId: "other" },
    { canSend: false },
    { senderReady: false },
    { templateAllowed: false },
    { remainingMessages: 1 },
    { template: "שלום" },
    { template: "$שם_האולם $קישור" },
  ]) {
    assert.throws(() => plan({ ...input, current: { ...input.current, ...patch } }, scheduled));
  }
});

test("the whole batch is held when any recipient, consent, preview or link is stale at dispatch", () => {
  const input = fixture();
  const scheduled = plan(input, null, due - 1).queue;
  const [first, second] = input.current.recipients;
  for (const patch of [
    { eventId: "other" },
    { guestId: "removed" },
    { revision: "changed" },
    { consentedPhone: null },
    { consentedPhone: first.consentedPhone },
    { phone: first.consentedPhone, consentedPhone: first.consentedPhone },
    { firstName: null },
    { phone: "123" },
    { rsvpLink: null },
    { rsvpLink: { ...second.rsvpLink, active: false } },
    { rsvpLink: { ...second.rsvpLink, issuedForGuestId: first.guestId } },
    { rsvpLink: { ...second.rsvpLink, url: first.rsvpLink.url } },
    { rsvpLink: { ...second.rsvpLink, url: first.rsvpLink.url + "?ref=other" } },
    { rsvpLink: { ...second.rsvpLink, eventId: "other" } },
    { rsvpLink: { ...second.rsvpLink, expiresAtMs: due } },
  ]) {
    const current = { ...input.current, recipients: [first, { ...second, ...patch }] };
    assert.throws(() => plan({ ...input, current }, scheduled), /Recipient/);
  }
  assert.equal(
    scheduled.jobs.some((job) => job.claimed),
    false,
  );
});

test("a repeated quote ID cannot claim a different audience or move the schedule forward", () => {
  const input = fixture();
  const scheduled = plan(input, null, due - 10).queue;
  assert.throws(() => plan(fixture(1), scheduled), /changed/);
  input.quote.scheduledAtMs -= 1;
  assert.throws(() => plan(input, scheduled, due - 1), /changed/);
});

test("the approved quote binds the batch price, currency and expiration at claim time", () => {
  const input = fixture();
  const scheduled = plan(input, null, due - 10).queue;
  for (const patch of [{ totalMinor: 124 }, { currency: "USD" }, { expiresAtMs: due + 2000 }]) {
    const quote = { ...input.quote, ...patch };
    const confirmation = {
      ...input.confirmation,
      totalMinor: quote.totalMinor,
      currency: quote.currency,
    };
    assert.throws(() => plan({ ...input, quote, confirmation }, scheduled), /changed/);
  }
  const { claims } = plan(input, scheduled);
  assert.equal(claims.length, 2);
  for (const job of claims) {
    assert.equal(job.totalMinor, input.quote.totalMinor);
    assert.equal(job.currency, input.quote.currency);
    assert.equal(job.expiresAtMs, input.quote.expiresAtMs);
  }
});

test("a scheduled quote must match every distinct guest, revision and attempt exactly once", () => {
  const input = fixture();
  const scheduled = plan(input, null, due - 10).queue;
  const [first, second] = scheduled.jobs;
  for (const replacement of [
    first,
    { ...second, guestId: "other" },
    { ...second, revision: "old" },
    { ...second, attempt: 2 },
  ]) {
    assert.throws(() => plan(input, { ...scheduled, jobs: [first, replacement] }), /changed/);
  }
  const duplicated = fixture();
  duplicated.quote.targets[1] = duplicated.quote.targets[0];
  assert.throws(() => plan(duplicated), /Duplicate delivery target/);
  input.quote.targets.reverse();
  assert.equal(plan(input, scheduled).claims.length, 2);
});

test("cancellation blocks scheduled work and retries, preserving in-flight status and receipts", () => {
  const input = fixture();
  const cancelled = cancelCampaign(plan(input, null, due - 1).queue);
  assert.equal(summarizeCampaignQueue(cancelled).counts.cancelled, 2);
  assert.deepEqual(plan(input, cancelled).claims, []);
  const inFlight = cancelCampaign(plan(input).queue);
  const first = receipt(accept(inFlight, 0, "a"), "a", "delivered");
  const second = recordCampaignSubmission(first, first.jobs[1].key, { kind: "rejected" });
  assert.deepEqual(
    second.jobs.map((job) => job.status),
    ["delivered", "failed"],
  );
  assert.deepEqual(plan(fixture(2, 2), second).claims, []);
});

test("only correlated verified receipts advance delivery, ignoring duplicate and late events", () => {
  const queue = accept(plan(fixture()).queue, 0, "a");
  assert.equal(queue.jobs[0].status, "queued");
  assert.throws(() => accept(queue, 1, "a"), /reused/);
  assert.equal(receipt(queue, "a", "sent", { verified: false }), queue);
  assert.equal(receipt(queue, "a", "sent", { senderId: "other" }), queue);
  assert.equal(receipt(queue, "b", "sent"), queue);
  assert.equal(receipt(queue, "a", "unknown"), queue);
  const sent = receipt(queue, "a", "sent");
  assert.equal(sent.jobs[0].status, "sent");
  const read = receipt(sent, "a", "read");
  assert.deepEqual(
    read.jobs.map((job) => job.status),
    ["read", "queued"],
  );
  for (const status of ["read", "sent", "delivered", "failed"])
    assert.equal(receipt(read, "a", status), read);
});

test("queued groups distinguish scheduling, uncertain submissions and provider acceptance", () => {
  const input = fixture(3);
  const scheduled = plan(input, null, due - 1).queue;
  assert.deepEqual(summarizeCampaignQueue(scheduled).queuedBreakdown, {
    scheduled: 3,
    unconfirmed: 0,
    accepted: 0,
  });
  const claimed = plan(input, scheduled).queue;
  const timeout = recordCampaignSubmission(claimed, claimed.jobs[2].key, { kind: "timeout" });
  const accepted = accept(accept(timeout, 0, "first"), 1, "second");
  assert.deepEqual(summarizeCampaignQueue(accepted).queuedBreakdown, {
    scheduled: 0,
    unconfirmed: 1,
    accepted: 2,
  });

  const failed = receipt(accepted, "first", "failed");
  const retry = fixture(1, 2);
  retry.quote.scheduledAtMs = due + 10;
  const mixed = plan(retry, failed).queue;
  assert.deepEqual(summarizeCampaignQueue(mixed), {
    recipients: 3,
    attempts: 4,
    counts: { queued: 3, sent: 0, delivered: 0, read: 0, failed: 0, cancelled: 0 },
    queuedBreakdown: { scheduled: 1, unconfirmed: 1, accepted: 1 },
  });

  const stopped = cancelCampaign(mixed);
  const updated = receipt(stopped, "second", "sent");
  assert.deepEqual(summarizeCampaignQueue(updated), {
    recipients: 3,
    attempts: 4,
    counts: { queued: 1, sent: 1, delivered: 0, read: 0, failed: 0, cancelled: 1 },
    queuedBreakdown: { scheduled: 0, unconfirmed: 1, accepted: 0 },
  });
});

test("only definitive failures permit fresh, separately approved attempts", () => {
  const initial = fixture();
  const { queue } = plan(initial);
  const retry = fixture(1, 2);
  assert.throws(() => plan(retry, queue), /attempt/);
  assert.equal(recordCampaignSubmission(queue, queue.jobs[0].key, { kind: "timeout" }), queue);
  const failed = receipt(accept(queue, 0, "old"), "old", "failed");
  assert.throws(
    () => plan({ ...retry, confirmation: initial.confirmation }, failed),
    /confirmation/,
  );
  assert.throws(() => plan(fixture(1, 3), failed), /attempt/);
  assert.throws(() => plan(fixture(2, 2), failed), /attempt/);
  const next = plan(retry, failed);
  assert.equal(next.claims.length, 1);
  assert.notEqual(next.claims[0].key, queue.jobs[0].key);
  assert.equal(next.claims[0].attempt, 2);
  assert.equal(receipt(next.queue, "old", "read"), next.queue);
  assert.throws(() => accept(next.queue, 2, "old"), /reused/);
  const delivered = receipt(accept(next.queue, 2, "new"), "new", "delivered");
  assert.equal(plan(retry, delivered).claims.length, 0);
  assert.equal(plan(initial, delivered).claims.length, 0);
  assert.deepEqual(summarizeCampaignQueue(delivered), {
    recipients: 2,
    attempts: 3,
    counts: { queued: 1, sent: 0, delivered: 1, read: 0, failed: 0, cancelled: 0 },
    queuedBreakdown: { scheduled: 0, unconfirmed: 1, accepted: 0 },
  });
});
