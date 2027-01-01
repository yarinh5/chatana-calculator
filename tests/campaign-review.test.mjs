import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  campaignPrice,
  campaignHistoryLabel,
  previewDigest,
  reviewedSelection,
  consentForOffer,
  validCampaignOffer,
  validCampaignStatus,
  validCampaignHistory,
  validDeliveryDetails,
  matchesDeliverySummary,
} from "../src/lib/campaign-review.ts";
import { createCampaignReviewHandler } from "../supabase/functions/_shared/rsvp-campaign-review.ts";
import {
  CampaignOfferChanged,
  CampaignQuoteBlocked,
} from "../supabase/functions/_shared/rsvp-campaign-store.ts";

const origin = "https://example.test";
const eventId = randomUUID(),
  actorId = randomUUID(),
  draftVersion = 2;
const offer = {
  quoteId: randomUUID(),
  draftVersion,
  senderSource: "central",
  totalMinor: 123,
  currency: "ILS",
  recipientCount: 2,
  scheduledAtMs: Date.now(),
  expiresAtMs: Date.now() + 180000,
};
const approval = consentForOffer(offer);
const status = {
  claimed: true,
  cancelled: false,
  recipients: 2,
  attempts: 2,
  scheduledAtMs: offer.scheduledAtMs,
  counts: { queued: 2, sent: 0, delivered: 0, read: 0, failed: 0, cancelled: 0 },
  queuedBreakdown: { scheduled: 0, unconfirmed: 0, accepted: 2 },
};
const quote = { action: "quote", eventId, draftVersion, previewDigest: "a".repeat(64) };
const confirm = { action: "confirm", eventId, draftVersion, approval };
const lookup = { action: "status", eventId, draftVersion, quoteId: offer.quoteId };
function request(data, headers = {}) {
  return new Request(origin + "/review", {
    method: "POST",
    headers: {
      Origin: origin,
      Authorization: "Bearer qa",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(data),
  });
}
function fixture({ store = {}, ...overrides } = {}) {
  const calls = [];
  const handler = createCampaignReviewHandler({
    allowedOrigin: origin,
    auth: {
      getUser: async (token) =>
        token === "qa"
          ? { data: { user: { id: actorId } }, error: null }
          : { data: { user: null }, error: {} },
    },
    store: {
      async quoteDraft(scope, _, digest) {
        calls.push(["quote", scope, digest]);
        return offer;
      },
      async confirmDraft(scope, ack) {
        calls.push(["confirm", scope, ack]);
        const campaignId = randomUUID(),
          senderId = randomUUID();
        const claims = Array.from({ length: ack.recipientCount }, () => {
          const guestId = randomUUID();
          return {
            guestId,
            key: JSON.stringify([eventId, campaignId, guestId, 1]),
            attempt: 1,
            quoteId: ack.quoteId,
            expiresAtMs: offer.expiresAtMs,
            claimed: true,
            status: "queued",
            providerMessageId: null,
          };
        });
        return {
          queue: { eventId, campaignId, senderId, senderSource: "central", cancelled: false },
          claims,
          messages: claims.map(({ key, guestId }) => ({
            key,
            guestId,
            senderId,
            body: "server-only-link",
            phone: "+972500000000",
            linkExpiresAtMs: offer.expiresAtMs,
          })),
        };
      },
      async draftStatus(scope, id) {
        calls.push(["status", scope, id]);
        return status;
      },
      canSubmit: async () => true,
      async recordClaim(_event, _campaign, claim, result) {
        calls.push(["record", claim.key, result.kind]);
        return true;
      },
      ...store,
    },
    pricing: { quote: async () => {} },
    eligibility: { verify: async () => {}, authorizedPhone: async () => "+972500000000" },
    transport: {
      concurrency: 1,
      timeoutMs: 1000,
      async submit(message) {
        calls.push(["accept", message.attemptKey]);
        return { kind: "accepted", providerMessageId: randomUUID() };
      },
    },
    ...overrides,
  });
  return { handler, calls };
}

test("different recipient, greeting, group size, number or wording invalidates a review of the same size", async () => {
  const guest = {
    guestId: randomUUID(),
    fullName: "משפחת טל",
    normalizedPhone: "+972501234567",
    groupSize: 3,
    message: "היי דנה",
  };
  const other = { ...guest, guestId: randomUUID(), normalizedPhone: "+972501234568" };
  const digest = (person) => previewDigest(reviewedSelection([person, other]));
  const initial = await digest(guest);
  assert.equal(initial, await previewDigest(reviewedSelection([other, guest])));
  for (const patch of [
    { guestId: randomUUID() },
    { fullName: "משפחת דן" },
    { normalizedPhone: "+972501234569" },
    { groupSize: 4 },
    { message: "שלום דנה" },
  ]) {
    assert.notEqual(await digest({ ...guest, ...patch }), initial);
  }
});
test("a dated preview also binds the event date seen by the organizer even for a custom greeting", () => {
  const row = {
    guestId: "one",
    fullName: "משפחת טל",
    normalizedPhone: "+972501234567",
    groupSize: 2,
    message: "ניפגש ב־15/04/2028",
  };
  const before = reviewedSelection([row], "2028-04-18");
  assert.notEqual(before, reviewedSelection([row], "2028-04-19"));
  assert.notEqual(before, reviewedSelection([row], null));
  assert.notEqual(reviewedSelection([row], null), reviewedSelection([row]));
  assert.equal(reviewedSelection([row], undefined), reviewedSelection([row]));
});
test("totals preserve exact minor units and cannot include another price, invalid count or a token", () => {
  for (const [currency, amount, price] of [
    ["ILS", 123, "1.23"],
    ["JPY", 123, "123"],
    ["KWD", 123, "0.123"],
    ["ILS", Number.MAX_SAFE_INTEGER, "90071992547409.91"],
  ]) {
    assert.equal(
      campaignPrice({ ...offer, totalMinor: amount, currency }).replace(/[^\d.]/g, ""),
      price,
    );
  }
  assert.equal(validCampaignOffer(offer), true);
  for (const patch of [
    { quoteId: "x" },
    { totalMinor: -1 },
    { totalMinor: 1.1 },
    { currency: "aa" },
    { recipientCount: 0 },
    { expiresAtMs: offer.scheduledAtMs },
    { token: "hidden" },
    { price: 2 },
  ])
    assert.equal(validCampaignOffer({ ...offer, ...patch }), false);
  assert.equal(validCampaignStatus(status), true);
  for (const patch of [
    { recipients: 3 },
    { attempts: 1 },
    { claimed: "true" },
    { targets: [] },
    { counts: { ...status.counts, queued: 1 } },
    { queuedBreakdown: undefined },
    { queuedBreakdown: { scheduled: 0, unconfirmed: 2, accepted: 1 } },
    { queuedBreakdown: { scheduled: 1, unconfirmed: -1, accepted: 2 } },
    { queuedBreakdown: { scheduled: 0, unconfirmed: 0.5, accepted: 1.5 } },
    { queuedBreakdown: { scheduled: 0, unconfirmed: 0, accepted: 2, providerId: "private" } },
    { claimed: false },
    { cancelled: true, queuedBreakdown: { scheduled: 1, unconfirmed: 0, accepted: 1 } },
  ])
    assert.equal(validCampaignStatus({ ...status, ...patch }), false);
});
test("the campaign heading follows confirmed results and never infers delivery from acceptance", () => {
  const label = (counts, queuedBreakdown = { scheduled: 0, unconfirmed: 0, accepted: 0 }) => {
    const row = { ...status, counts: { ...status.counts, queued: 0, ...counts }, queuedBreakdown };
    assert.equal(validCampaignStatus(row), true);
    return campaignHistoryLabel({ status: row, blockedBy: null });
  };
  assert.equal(label({ queued: 2 }, status.queuedBreakdown), "הביצוע התחיל");
  assert.equal(
    label({ queued: 1, sent: 1 }, { scheduled: 0, unconfirmed: 1, accepted: 0 }),
    "ממתין לאימות מהספק",
  );
  assert.equal(label({ sent: 1, read: 1 }), "הביצוע התחיל");
  assert.equal(label({ delivered: 1, read: 1 }), "כל ההודעות נמסרו");
  assert.equal(label({ failed: 2 }), "כל ההודעות נכשלו");
  assert.equal(label({ failed: 1, read: 1 }), "חלק מההודעות נכשלו");
});

test("only verified actor and allowed origin reach the review store", async () => {
  const { handler, calls } = fixture();
  assert.equal((await handler(request(quote, { Origin: "https://other.test" }))).status, 403);
  assert.equal((await handler(request(quote, { Authorization: "" }))).status, 401);
  assert.equal((await handler(request(quote, { Authorization: "Bearer invalid" }))).status, 401);
  for (const data of [
    { ...quote, actorId: randomUUID() },
    { ...quote, guestIds: [] },
    { ...quote, previewDigest: "" },
    { ...quote, draftVersion: 0 },
    { ...confirm, approval: { ...approval, confirmed: false } },
    { ...confirm, approval: { ...approval, senderId: "x" } },
    { ...lookup, quoteId: "-" },
    { ...lookup, action: "send" },
  ]) {
    assert.equal((await handler(request(data))).status, 400);
  }
  assert.deepEqual(calls, []);
  const res = await handler(request(quote));
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await res.json(), { offer });
  assert.deepEqual(calls, [["quote", { actorId, eventId, draftVersion }, quote.previewDigest]]);
});
test("browser receives status only and looking it up cannot repeat a confirmation", async () => {
  const { handler, calls } = fixture();
  for (const body of [confirm, lookup, lookup])
    assert.deepEqual(await (await handler(request(body))).json(), { status });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["confirm", "accept", "record", "accept", "record", "status", "status", "status"],
  );
  assert.deepEqual(calls[0][2], approval);
});
test("an unclaimed approval reports only its own current scheduling decision", async () => {
  const pending = {
    ...status,
    claimed: false,
    queuedBreakdown: { scheduled: 2, unconfirmed: 0, accepted: 0 },
  };
  const entry = {
    quoteId: offer.quoteId,
    draftVersion,
    senderSource: "central",
    status: pending,
    blockedBy: "draft",
  };
  const other = { ...entry, quoteId: randomUUID(), blockedBy: null };
  const review = (rows) =>
    fixture({
      store: {
        draftStatus: async () => pending,
        history: async (scope) => {
          assert.deepEqual(scope, { actorId, eventId });
          return rows;
        },
      },
    }).handler(request(lookup));
  for (const blockedBy of [null, "draft", "recipients", "access", "expired"]) {
    const result = await review([other, { ...entry, blockedBy }]);
    assert.deepEqual(await result.json(), { status: pending, blockedBy });
  }
  for (const rows of [
    [other],
    [entry, entry],
    [{ ...entry, draftVersion: draftVersion + 1 }],
    [{ ...entry, blockedBy: "other" }],
    [{ ...entry, status: { ...pending, scheduledAtMs: pending.scheduledAtMs + 1 } }],
  ]) {
    assert.equal((await review(rows)).status, 502);
  }
  // The worker can claim a pending run between the two reads.
  const progressed = await review([{ ...entry, status, blockedBy: null }]);
  assert.deepEqual(await progressed.json(), { status, blockedBy: null });
});
test("delivery details require a verified actor, the precise original approval and return no contact data", async () => {
  const body = { ...lookup, action: "deliveryDetails" };
  const rows = [
    { guestId: randomUUID(), state: "failed", attempt: 2 },
    { guestId: null, state: "scheduled", attempt: 1 },
  ];
  const scopes = [];
  const { handler, calls } = fixture({
    store: {
      deliveryDetails: async (scope, id) => {
        scopes.push([scope, id]);
        return rows;
      },
    },
  });
  assert.equal((await handler(request(body, { Authorization: "Bearer invalid" }))).status, 401);
  for (const patch of [
    { actorId },
    { guestId: randomUUID() },
    { quoteId: null },
    { draftVersion: 0 },
  ]) {
    assert.equal((await handler(request({ ...body, ...patch }))).status, 400);
  }
  assert.equal(scopes.length, 0);
  const response = await handler(request(body));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { details: rows });
  assert.deepEqual(scopes, [[{ eventId, actorId, draftVersion }, offer.quoteId]]);
  assert.deepEqual(calls, []);
  for (const invalid of [
    null,
    [],
    [rows[0], rows[0]],
    [{ ...rows[1], needsReview: "private" }],
    [{ ...rows[1], needsReview: true, attempt: 2 }],
    [{ ...rows[1], needsReview: true, phone: "private" }],
    ...[
      { needsReview: true },
      { phone: "private" },
      { providerId: "secret" },
      { name: "private" },
      { state: "queued" },
      { state: "toString" },
      { guestId: "private" },
      { attempt: 0 },
      { attempt: 1.2 },
    ].map((patch) => [{ ...rows[0], ...patch }]),
  ]) {
    const invalidHandler = fixture({ store: { deliveryDetails: async () => invalid } }).handler;
    const rejected = await invalidHandler(request(body));
    assert.equal(rejected.status, 502);
    assert.deepEqual(await rejected.json(), { error: "campaign_review_unavailable" });
  }
});

test("a scheduled audience change invalidates an older summary even when counts still match", async () => {
  const scheduled = {
    ...status,
    claimed: false,
    queuedBreakdown: { scheduled: 2, unconfirmed: 0, accepted: 0 },
  };
  const original = [
    { guestId: randomUUID(), state: "scheduled", attempt: 1 },
    { guestId: randomUUID(), state: "scheduled", attempt: 1 },
  ];
  const changed = [original[0], { ...original[1], guestId: null, needsReview: true }];
  const { handler } = fixture({ store: { deliveryDetails: async () => changed } });
  const response = await handler(request({ ...lookup, action: "deliveryDetails" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { details: changed });
  assert.ok(matchesDeliverySummary(original, scheduled, null));
  assert.ok(matchesDeliverySummary(changed, scheduled, "recipients"));
  assert.ok(!matchesDeliverySummary(original, scheduled, "recipients"));
  for (const block of [null, "draft", "access", "expired"])
    assert.ok(!matchesDeliverySummary(changed, scheduled, block));
});

test("breakdown and counters must describe the same deliveries, including retries and anonymous rows", () => {
  const rows = [
    { guestId: null, state: "accepted", attempt: 1 },
    { guestId: null, state: "accepted", attempt: 1 },
  ];
  assert.ok(validDeliveryDetails(rows));
  assert.ok(matchesDeliverySummary(rows, status));
  assert.ok(!matchesDeliverySummary(rows.slice(1), status));
  for (const patch of [
    { attempt: 2 },
    { state: "unconfirmed" },
    { state: "scheduled" },
    { state: "sent" },
    { state: "failed" },
  ]) {
    assert.ok(!matchesDeliverySummary([rows[0], { ...rows[1], ...patch }], status));
  }
});

test("history is actor scoped, contains summaries only and cannot request another user's data", async () => {
  const entry = {
    quoteId: offer.quoteId,
    draftVersion,
    senderSource: "couple",
    status,
    blockedBy: null,
  };
  const body = { action: "history", eventId };
  const calls = [];
  const { handler } = fixture({
    store: {
      history: async (scope) => {
        calls.push(scope);
        return [entry];
      },
    },
  });
  for (const extra of [{ actorId }, { draftVersion }, { quoteId: offer.quoteId }, { eventId: "" }])
    assert.equal((await handler(request({ ...body, ...extra }))).status, 400);
  assert.equal((await handler(request(body, { Authorization: "" }))).status, 401);
  assert.deepEqual(await (await handler(request(body))).json(), { history: [entry] });
  assert.deepEqual(calls, [{ actorId, eventId }]);
  const blocked = {
    ...entry,
    blockedBy: "recipients",
    status: {
      ...status,
      claimed: false,
      queuedBreakdown: { scheduled: 2, unconfirmed: 0, accepted: 0 },
    },
  };
  const pending = fixture({ store: { history: async () => [blocked] } });
  assert.deepEqual(await (await pending.handler(request(body))).json(), { history: [blocked] });
  for (const rows of [
    [{ ...blocked, status }],
    [{ ...blocked, status: { ...blocked.status, cancelled: true } }],
    [{ ...blocked, guestId: "private" }],
    [entry, entry],
    [{ ...entry, phone: "private" }],
    [{ ...entry, status: { ...status, url: "secret" } }],
    [{ ...entry, senderSource: "invalid" }],
    [{ ...entry, blockedBy: "draft" }],
    [{ ...entry, blockedBy: "unknown", status: { ...status, claimed: false } }],
    null,
  ]) {
    assert.equal(validCampaignHistory(rows), false);
    const response = await fixture({ store: { history: async () => rows } }).handler(request(body));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "campaign_review_unavailable" });
  }
});

test("previous invitations return only excluded guest IDs for the authenticated actor and event", async () => {
  const body = { action: "previousInvitations", eventId };
  const scopes = [];
  const ids = [randomUUID(), randomUUID()];
  const { handler, calls } = fixture({
    store: {
      previousInvitations: async (scope) => {
        scopes.push(scope);
        return scopes.length === 1 ? ids : [];
      },
    },
    pricing: null,
    eligibility: null,
  });
  for (const extra of [
    { actorId: randomUUID() },
    { guestIds: ids },
    { draftVersion },
    { eventId: "" },
  ])
    assert.equal((await handler(request({ ...body, ...extra }))).status, 400);
  assert.equal((await handler(request(body, { Authorization: "Bearer invalid" }))).status, 401);
  assert.deepEqual(scopes, []);
  for (const excludedGuestIds of [ids, []]) {
    const response = await handler(request(body));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { excludedGuestIds });
  }
  assert.deepEqual(scopes, [
    { actorId, eventId },
    { actorId, eventId },
  ]);
  assert.deepEqual(calls, []);
});

test("invalid or unavailable invitation history cannot masquerade as an empty exclusion list", async () => {
  const id = randomUUID();
  for (const result of [
    null,
    id,
    [id, id],
    [id, "invalid"],
    [{ guestId: id, phone: "private" }],
    Error("private"),
  ]) {
    const { handler } = fixture({
      store: {
        previousInvitations: async () => {
          if (result instanceof Error) throw result;
          return result;
        },
      },
    });
    const response = await handler(request({ action: "previousInvitations", eventId }));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "campaign_review_unavailable" });
  }
});

test("cancel requires an exact reference, successful write and verified unclaimed cancellation", async () => {
  const cancelled = {
    ...status,
    claimed: false,
    cancelled: true,
    counts: { ...status.counts, queued: 0, cancelled: 2 },
    queuedBreakdown: { scheduled: 0, unconfirmed: 0, accepted: 0 },
  };
  const body = { ...lookup, action: "cancel" };
  const calls = [];
  const { handler } = fixture({
    store: {
      cancelApproval: async (scope, id) => {
        calls.push([scope, id]);
        return true;
      },
      draftStatus: async () => cancelled,
    },
  });
  for (const patch of [{ actorId }, { quoteId: "" }, { draftVersion: 0 }, { approval }])
    assert.equal((await handler(request({ ...body, ...patch }))).status, 400);
  assert.deepEqual(await (await handler(request(body))).json(), { status: cancelled });
  assert.deepEqual(calls, [[{ eventId, actorId, draftVersion }, offer.quoteId]]);
  for (const [written, snapshot, expected] of [
    [false, cancelled, 409],
    [true, status, 502],
    [true, null, 502],
    [true, { ...cancelled, claimed: true }, 502],
  ]) {
    const response = await fixture({
      store: { cancelApproval: async () => written, draftStatus: async () => snapshot },
    }).handler(request(body));
    assert.equal(response.status, expected);
  }
});

for (const reason of [
  "campaign_template_unavailable",
  "campaign_sender_unavailable",
  "campaign_offer_changed",
]) {
  test(reason + " allows repricing only after checking for a concurrent approval", async () => {
    for (const [result, expected] of [
      [null, 409],
      [status, 200],
      [undefined, 502],
    ]) {
      const { handler, calls } = fixture({
        store: {
          async confirmDraft() {
            if (reason === "campaign_offer_changed") throw new CampaignOfferChanged("private");
            throw new CampaignQuoteBlocked(reason);
          },
          async draftStatus(scope, id) {
            calls.push([scope, id]);
            if (result === undefined) throw Error("private lookup details");
            return result;
          },
        },
      });
      const response = await handler(request(confirm));
      assert.equal(response.status, expected);
      assert.deepEqual(calls, [[{ actorId, eventId, draftVersion }, offer.quoteId]]);
      assert.deepEqual(
        await response.json(),
        result === null
          ? { error: reason }
          : result
            ? { status }
            : { error: "campaign_review_unavailable" },
      );
    }
  });
}

test("no default provider, no exception details or unexpected fields in review responses", async () => {
  const closed = fixture({ transport: undefined });
  for (const body of [quote, confirm])
    assert.equal((await closed.handler(request(body))).status, 503);
  assert.deepEqual(closed.calls, []);
  for (const [override, body] of [
    [
      {
        transport: {
          concurrency: 1,
          timeoutMs: 1000,
          async submit() {
            throw Error("secret");
          },
        },
      },
      confirm,
    ],
    [{ store: { quoteDraft: async () => ({ ...offer, token: "secret" }) } }, quote],
    [{ store: { draftStatus: async () => ({ ...status, queue: "secret" }) } }, lookup],
  ]) {
    const result = await fixture(override).handler(request(body));
    assert.equal(result.ok, false);
    assert.deepEqual(await result.json(), { error: "campaign_review_unavailable" });
  }
});
