import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createCampaignDispatcher } from "../supabase/functions/_shared/rsvp-campaign-dispatch.ts";
import {
  CampaignOfferChanged,
  createCampaignStore,
} from "../supabase/functions/_shared/rsvp-campaign-store.ts";

const origin = "https://example.test";
const originDigest = createHash("sha256").update(origin).digest("hex");
const token = (id) => id.padEnd(43, "x");

// Exercise the real loader, worker, planner and dispatcher. Only the RPC and
// provider boundaries are simulated. No guest data crosses a network.
function fixture(t, { size = 8, concurrency = 4, timeoutMs = 8000, issueFirst = false } = {}) {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const control = new AbortController();
  const scope = { actorId: randomUUID(), eventId: randomUUID(), draftVersion: 1 };
  const confirmation = {
    confirmed: true,
    quoteId: randomUUID(),
    recipientCount: size,
    currency: "ILS",
    totalMinor: 0,
  };
  const recipients = Array.from({ length: size }, (_, i) => ({
    guestId: randomUUID(),
    revision: randomUUID(),
    phone: "+97250" + (1000000 + i),
    firstName: i % 2 ? "דנה" : "אורי",
    linkId: issueFirst && i === 0 ? null : randomUUID(),
    expiresAtMs: issueFirst && i === 0 ? null : start + 120000,
  }));
  const batch = {
    ...scope,
    ...confirmation,
    confirmation,
    scheduledAtMs: start,
    expiresAtMs: start + 60000,
    senderSource: "central",
    senderId: randomUUID(),
    capacityId: randomUUID(),
    campaignId: randomUUID(),
    originDigest,
    remainingMessages: size,
    template: "שלום $שם_פרטי $קישור",
    variables: { weddingDate: "", coupleNames: "", venueName: "" },
    recipients,
  };
  const byGuest = new Map(recipients.map((r) => [r.guestId, r]));
  const lookups = [],
    commits = [],
    messages = [];
  let peak = 0,
    pending = 0;
  const mock = {
    async lookup({ linkId }) {
      // Overlapping requests finish in a single simulated 70ms window.
      const end = now + 70;
      await Promise.resolve();
      now = Math.max(now, end);
      return origin + "/rsvp/" + token(linkId);
    },
    advance(ms) {
      now += ms;
    },
    get peak() {
      return peak;
    },
    lookups,
    commits,
    messages,
    recipients,
    control,
  };
  const policy = {
    async verify() {
      return {
        quoteId: batch.quoteId,
        senderId: batch.senderId,
        canSend: true,
        senderReady: true,
        templateAllowed: true,
        consents: recipients
          .map(({ guestId, phone }) => ({ guestId, consentedPhone: phone }))
          .reverse(),
      };
    },
    async resolveLink(request, signal) {
      lookups.push(request.guestId);
      peak = Math.max(peak, ++pending);
      try {
        return await mock.lookup(request, signal);
      } finally {
        pending--;
      }
    },
    async authorizedPhone({ guestId }) {
      return byGuest.get(guestId).phone;
    },
  };
  function rpc(name, args) {
    if (name === "read_campaign_draft_inputs")
      return { ...batch, offer: args._quote_id ? batch : null, audienceDigest: "a".repeat(64) };
    if (name === "save_campaign_offer") {
      mock.offers++;
      return true;
    }
    if (name === "read_pending_campaign_inputs") return batch;
    if (name === "read_campaign_queue") {
      if (!mock.scheduled) return null;
      return {
        ...batch,
        cancelled: false,
        jobs: recipients.map(({ guestId, revision, linkId }) => ({
          ...confirmation,
          guestId,
          revision,
          attempt: 1,
          issueOnClaim: linkId === null,
          scheduledAtMs: batch.scheduledAtMs,
          expiresAtMs: batch.expiresAtMs,
          claimed: false,
          providerMessageId: null,
          status: "queued",
        })),
      };
    }
    if (name === "commit_campaign_batch") {
      commits.push(args._quote.targets);
      return {
        committed: true,
        links: recipients
          .filter((r) => !r.linkId)
          .map(({ guestId }) => ({
            guestId,
            token: token(guestId),
            expiresAtMs: start + 120000,
          })),
      };
    }
    if (name === "can_submit_campaign_attempt" || name === "transition_campaign_attempt")
      return true;
    throw Error("Unexpected mock RPC");
  }
  const store = createCampaignStore(
    {
      async rpc(name, args) {
        if (mock.reject?.name === name) {
          const { error, thrown, data = null } = mock.reject;
          if (thrown) throw error;
          return { data, error };
        }
        return { data: rpc(name, args), error: null };
      },
    },
    origin,
  );
  const dispatch = createCampaignDispatcher(
    store,
    {
      timeoutMs,
      concurrency,
      canPrepareTemplate: (scope) => mock.checkTemplate(scope),
      async submit({ phone, body }) {
        messages.push({ phone, body });
        return { kind: "accepted", providerMessageId: randomUUID() };
      },
    },
    control.signal,
  );
  mock.prices = 0;
  mock.offers = 0;
  mock.checkTemplate = () => true;
  mock.templateScope = {
    senderSource: batch.senderSource,
    senderId: batch.senderId,
    quoteId: batch.quoteId,
    template: batch.template,
  };
  mock.eventId = scope.eventId;
  mock.price = (source, limits = {}) =>
    store.quoteDraft(
      scope,
      {
        async quote(_, signal) {
          mock.prices++;
          await mock.waitForPrice?.(signal);
          return batch;
        },
      },
      undefined,
      source && { source: { ...policy, ...source }, timeoutMs, signal: control.signal, ...limits },
    );
  mock.run = (scheduled = false) => {
    mock.scheduled = scheduled;
    return scheduled
      ? dispatch.resumePending(batch, policy, now)
      : dispatch.confirmDraft(scope, confirmation, policy);
  };
  return mock;
}

test("only explicit refusals of a quoted selection allow a fresh confirmation", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  const read = "read_campaign_draft_inputs";
  const commit = "commit_campaign_batch";
  const changed = { code: "PT409", message: "CAMPAIGN_OFFER_CHANGED", details: "private" };
  const incomplete = { ...changed, message: "CAMPAIGN_INCOMPLETE_SELECTION" };
  const mismatch = { code: "22023", message: "CAMPAIGN_TARGET_MISMATCH" };
  for (const [name, error, expected, extra] of [
    [read, changed, true],
    [read, incomplete, true],
    [commit, changed, true],
    [commit, incomplete, true],
    [commit, mismatch, true],
    [read, mismatch, false],
    [commit, { ...changed, code: "22023" }, false],
    [commit, { ...changed, message: "private" }, false],
    [commit, changed, false, { thrown: true }],
    [commit, changed, false, { data: { committed: true } }],
  ]) {
    f.reject = { name, error, ...extra };
    await assert.rejects(
      f.run(),
      (failure) =>
        failure instanceof CampaignOfferChanged === expected &&
        failure.message === "Campaign storage failed: " + name,
    );
  }
  f.reject = { name: read, error: incomplete };
  await assert.rejects(f.price(), (failure) => !(failure instanceof CampaignOfferChanged));
  assert.equal(f.messages.length, 0);
});

test("pricing checks only existing link identifiers and never resolves a bearer URL", async (t) => {
  const f = fixture(t, { size: 3, issueFirst: true });
  const calls = [];
  const offer = await f.price({
    async canResolveLinks(request) {
      calls.push(request);
      return true;
    },
  });
  assert.deepEqual(calls, [
    {
      eventId: f.eventId,
      links: f.recipients.slice(1).map(({ guestId, linkId }) => ({ guestId, linkId })),
    },
  ]);
  assert.equal(offer.recipientCount, 3);
  assert.deepEqual([f.prices, f.offers, f.lookups.length, f.commits.length], [1, 1, 0, 0]);
});

test("pricing without prior links does not depend on a resolver", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  assert.equal((await f.price()).recipientCount, 1);
});

test("no offer is persisted if the quoted sender cannot use the saved template", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  for (const decision of [false, "true", null]) {
    const seen = [];
    await assert.rejects(
      f.price(
        {},
        {
          canPrepareTemplate(request) {
            seen.push(request);
            return decision;
          },
        },
      ),
      /^Error: campaign_template_unavailable$/,
    );
    assert.deepEqual(seen, [f.templateScope]);
  }
  assert.equal(f.offers, 0);
});

test("a disconnected sender blocks pricing before the offer reaches storage", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  await assert.rejects(
    f.price({}, { canPrepareTemplate: () => "sender_unavailable" }),
    /^Error: campaign_sender_unavailable$/,
  );
  assert.equal(f.offers, 0);
});

for (const scheduled of [false, true]) {
  test(
    "template removed during link checks stops " +
      (scheduled ? "resume" : "confirmation") +
      " before any claim",
    async (t) => {
      const f = fixture(t, { size: 3, issueFirst: true });
      const seen = [];
      const lookup = f.lookup;
      let approved = true;
      f.checkTemplate = (request) => {
        seen.push(request);
        return approved;
      };
      f.lookup = async (request) => {
        approved = false;
        return lookup(request);
      };
      await assert.rejects(f.run(scheduled), /^Error: campaign_template_unavailable$/);
      assert.deepEqual(seen, [f.templateScope]);
      assert.deepEqual([f.commits.length, f.messages.length], [0, 0]);
      approved = true;
      f.lookup = lookup;
      assert.equal((await f.run(scheduled)).accepted, 3);
      assert.equal(f.commits.length, 1);
    },
  );
}

test("a cancelled review with no existing links never requests pricing", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  f.control.abort();
  await assert.rejects(f.price({}), /^Error: Campaign pricing unavailable$/);
  assert.deepEqual([f.prices, f.offers, f.lookups.length, f.commits.length], [0, 0, 0, 0]);
});

for (const reason of ["cancelled", "timeout"]) {
  test("a " + reason + " pricing request cannot publish late terms", async (t) => {
    const f = fixture(t, { size: 2, issueFirst: true });
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    f.waitForPrice = (signal) => {
      started.resolve(signal);
      return reply.promise; // A pricing adapter may ignore its signal.
    };
    const result = f
      .price(
        { canResolveLinks: async () => true },
        {
          timeoutMs: reason === "timeout" ? 25 : 2000,
        },
      )
      .then(
        () => "saved",
        (error) => error.message,
      );
    const signal = await started.promise;
    if (reason === "cancelled") f.control.abort();
    let timer;
    try {
      const state = await Promise.race([
        result,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("still waiting"), 500);
        }),
      ]);
      assert.equal(state, "Campaign pricing unavailable");
      assert.equal(signal?.aborted, true);
    } finally {
      clearTimeout(timer);
      reply.resolve();
      await result;
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      [f.prices, f.offers, f.lookups.length, f.commits.length, f.messages.length],
      [1, 0, 0, 0, 0],
    );
    assert.equal(
      (
        await f.price(
          { canResolveLinks: async () => true },
          { signal: new AbortController().signal },
        )
      ).recipientCount,
      2,
    );
    assert.deepEqual([f.prices, f.offers], [2, 1]);
  });
}

test("an aborted review cannot persist an offer even after a template check", async (t) => {
  const f = fixture(t, { size: 1, issueFirst: true });
  await assert.rejects(
    f.price(
      {},
      {
        canPrepareTemplate: () => {
          f.control.abort();
          return true;
        },
      },
    ),
    /^Error: Campaign pricing unavailable$/,
  );
  assert.deepEqual([f.prices, f.offers, f.commits.length], [1, 0, 0]);
});

test("missing, unavailable, interrupted or failing link checks prevent a new offer", async (t) => {
  const f = fixture(t);
  const denied = /^Error: campaign_links_unavailable$/;
  for (const source of [
    undefined,
    {},
    { canResolveLinks: async () => true, resolveLink: undefined },
    { canResolveLinks: async () => false },
    { canResolveLinks: async () => "yes" },
    {
      canResolveLinks: async () => {
        throw Error("private provider error");
      },
    },
  ])
    await assert.rejects(f.price(source), denied);
  let interrupted = false;
  await assert.rejects(
    f.price(
      {
        canResolveLinks: (_, signal) =>
          new Promise(() =>
            signal.addEventListener("abort", () => {
              interrupted = true;
            }),
          ),
      },
      { timeoutMs: 10 },
    ),
    denied,
  );
  assert.equal(interrupted, true);
  f.control.abort();
  await assert.rejects(f.price({ canResolveLinks: async () => true }), denied);
  assert.deepEqual([f.prices, f.offers, f.lookups.length, f.commits.length], [0, 0, 0, 0]);
});

for (const scheduled of [false, true]) {
  test(
    "1,001 existing links fit the approval window with bounded lookups on " +
      (scheduled ? "resume" : "confirmation"),
    async (t) => {
      const f = fixture(t, { size: 1001 });
      const started = Date.now();
      assert.deepEqual(await f.run(scheduled), { accepted: 1001, rejected: 0, unresolved: 0 });
      assert.equal(f.peak, 4);
      assert.equal(Date.now() - started, Math.ceil(1001 / 4) * 70);
      const ids = f.recipients.map((r) => r.guestId);
      assert.deepEqual(f.lookups, ids);
      assert.deepEqual(
        f.commits.map((batch) => batch.map((r) => r.guestId)),
        [ids],
      );
      assert.equal(new Set(f.messages.map((r) => r.phone)).size, 1001);
    },
  );
}

test("out-of-order lookups leave names, destinations and the newly issued link bound to their guest", async (t) => {
  const f = fixture(t, { concurrency: 2, issueFirst: true });
  const held = Promise.withResolvers();
  f.lookup = async ({ guestId, linkId }) => {
    if (guestId === f.recipients[1].guestId) await held.promise;
    if (guestId === f.recipients[3].guestId) held.resolve();
    return origin + "/rsvp/" + token(linkId);
  };
  assert.equal((await f.run()).accepted, f.recipients.length);
  assert.ok(!f.lookups.includes(f.recipients[0].guestId));
  for (const { phone, guestId, linkId, firstName } of f.recipients) {
    const outbound = f.messages.find((m) => m.phone === phone);
    assert.ok(
      outbound?.body === "שלום " + firstName + " " + origin + "/rsvp/" + token(linkId ?? guestId),
    );
  }
});

for (const failure of ["invalid", "aborted", "timeout", "quote expired", "link expired"]) {
  test(failure + " stops new work and prevents even a partial claim", async (t) => {
    const f = fixture(t, { concurrency: 2, timeoutMs: failure === "timeout" ? 20 : 8000 });
    const held = Promise.withResolvers();
    const signals = [];
    if (failure === "link expired") f.recipients.at(-1).expiresAtMs = Date.now() + 100;
    f.lookup = async ({ linkId }, signal) => {
      signals.push(signal);
      if (signals.length === 2) {
        if (failure === "invalid") return null;
        if (failure === "aborted") f.control.abort();
        if (failure === "quote expired") f.advance(60000);
        if (failure === "link expired") f.advance(100);
        if (failure.endsWith("expired")) return origin + "/rsvp/" + token(linkId);
      }
      // A non-cooperative lookup can finish even after its signal was aborted.
      await held.promise;
      return origin + "/rsvp/" + token(linkId);
    };
    try {
      await assert.rejects(f.run(true), /Campaign eligibility verification failed/);
      assert.ok(signals[0].aborted);
    } finally {
      held.resolve();
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.lookups.length, 2);
    assert.equal(f.commits.length, 0);
    assert.equal(f.messages.length, 0);
  });
}
