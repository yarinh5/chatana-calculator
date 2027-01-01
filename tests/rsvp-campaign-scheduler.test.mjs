import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { runCampaignScheduler } from "../supabase/functions/_shared/rsvp-campaign-scheduler.ts";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";

const reservation = (quoteId) => ({ quoteId, scheduledAtMs: 100, actorId: "private" });
function options(controller, store) {
  return {
    signal: controller.signal,
    batchSize: 1,
    pollIntervalMs: 1,
    eligibility: {
      verify: async () => assert.fail("unexpected policy lookup"),
      authorizedPhone: async () => "private",
    },
    transport: {
      concurrency: 1,
      timeoutMs: 1000,
      async submit() {
        assert.fail("no approved messages");
      },
    },
    store: {
      pending: async () => [],
      expire: async () => 0,
      resumePending: async () => null,
      recordClaim: async () => false,
      canSubmit: async () => true,
      ...store,
    },
  };
}

test("configuration is validated before any schedule or expiry operation", async () => {
  let reads = 0;
  for (const timeout of [0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
    assert.throws(
      () => createCampaignStore({ rpc: () => ++reads }, "https://example.test", timeout),
      /Invalid campaign storage timeout/,
    );
  }
  const services = options(new AbortController(), {
    expire: async () => ++reads,
  });
  for (const invalid of [
    { transport: undefined },
    { eligibility: {} },
    { batchSize: 0 },
    { pollIntervalMs: 0 },
    { pollIntervalMs: 2 ** 31 },
  ]) {
    const scheduler = runCampaignScheduler({ ...services, ...invalid });
    await assert.rejects(scheduler.next(), /Invalid campaign scheduler/);
  }
  assert.equal(reads, 0);
});

test("a failed claim and a failed discovery do not rewind paging or expose identifiers", async () => {
  const control = new AbortController();
  const cursors = [];
  const attempted = [];
  const services = options(control, {
    async expire() {
      if (cursors.length === 0) throw Error("private error");
      return 1;
    },
    async pending(limit, cursor) {
      cursors.push(cursor);
      if (cursors.length === 2) throw Error("private error");
      if (cursors.length === 1) return [reservation("first")];
      if (cursors.length === 3) return [reservation("second")];
      return [];
    },
    async resumePending(row, policy) {
      attempted.push([row.quoteId, policy]);
      if (row.quoteId === "first") throw Error("private payload after a lost response");
      return null;
    },
  });
  const reports = [];
  for await (const report of runCampaignScheduler(services)) {
    reports.push(report);
    if (reports.length === 5) break;
  }
  assert.deepEqual(cursors, [
    undefined,
    { quoteId: "first", scheduledAtMs: 100 },
    { quoteId: "first", scheduledAtMs: 100 },
    { quoteId: "second", scheduledAtMs: 100 },
    undefined,
  ]);
  assert.deepEqual(attempted, [
    ["first", services.eligibility],
    ["second", services.eligibility],
  ]);
  assert.equal(reports[0].expiryFailed, true);
  assert.equal(reports[0].batchErrors, 1);
  assert.equal(reports[1].discoveryFailed, true);
  assert.equal(reports[2].batchErrors, 0);
  assert.equal(reports[3].expired, 1);
  assert.equal(reports[3].inspected, 0);
  assert.doesNotMatch(JSON.stringify(reports), /private|first|second|quoteId/);
  assert.equal(getEventListeners(control.signal, "abort").length, 0);
});

// Real store, planner and dispatcher. Only the RPC transport and provider are synthetic.
function scheduledWork(control, stopAtRpc, stall) {
  const now = Date.now();
  const origin = "https://example.test";
  const phone = "+972501000000";
  const batches = [0, 1].map((i) => {
    const quoteId = randomUUID();
    const expiresAtMs = now + 60000;
    return {
      eventId: randomUUID(),
      actorId: randomUUID(),
      campaignId: randomUUID(),
      capacityId: randomUUID(),
      quoteId,
      scheduledAtMs: now - 1000 + i,
      expiresAtMs,
      confirmation: { confirmed: true, quoteId, recipientCount: 1, currency: "ILS", totalMinor: 0 },
      senderId: randomUUID(),
      senderSource: "central",
      draftVersion: 1,
      remainingMessages: 0,
      template: "שלום $קישור",
      variables: { weddingDate: "", coupleNames: "", venueName: "" },
      recipients: [
        {
          guestId: randomUUID(),
          revision: randomUUID(),
          phone,
          firstName: null,
          linkId: randomUUID(),
          expiresAtMs,
        },
      ],
    };
  });
  const claimed = [];
  const sent = [];
  const reads = [];
  function rpc(name, args) {
    if (name === stopAtRpc) control.abort();
    if (name === "expire_campaign_batches") return 0;
    if (name === "list_pending_campaign_batches") return batches;
    const batch = batches.find((b) => b.campaignId === args._campaign_id);
    if (name === "read_pending_campaign_inputs") return batch;
    if (name === "read_campaign_queue") {
      reads.push(batch.quoteId);
      const { guestId, revision } = batch.recipients[0];
      return {
        ...batch,
        cancelled: false,
        jobs: [
          {
            ...batch.confirmation,
            guestId,
            revision,
            scheduledAtMs: batch.scheduledAtMs,
            expiresAtMs: batch.expiresAtMs,
            attempt: 1,
            claimed: false,
            status: "queued",
            issueOnClaim: false,
            providerMessageId: null,
          },
        ],
      };
    }
    if (name === "commit_campaign_batch") {
      claimed.push(args._quote.quoteId);
      return { committed: true, links: [] };
    }
    if (name === "can_submit_campaign_attempt" || name === "transition_campaign_attempt")
      return true;
    throw Error("unexpected RPC");
  }
  let held = false;
  const store = createCampaignStore(
    {
      async rpc(name, args) {
        const data = rpc(name, args);
        if (!held && name === stall?.name) {
          held = true;
          stall.started?.();
          await stall.release;
        }
        return { data, error: null };
      },
    },
    origin,
    stall?.timeoutMs,
  );
  const services = options(control, store);
  services.batchSize = batches.length;
  services.transport.timeoutMs = 20;
  services.transport.submit = async ({ quoteId }) => {
    sent.push(quoteId);
    return { kind: "accepted", providerMessageId: "wamid.synthetic" };
  };
  services.eligibility = {
    async verify({ quoteId, senderId, guestIds }) {
      return {
        quoteId,
        senderId,
        canSend: true,
        senderReady: true,
        templateAllowed: true,
        consents: guestIds.map((guestId) => ({ guestId, consentedPhone: phone })),
      };
    },
    async resolveLink() {
      return origin + "/rsvp/" + "A".repeat(43);
    },
    async authorizedPhone() {
      return phone;
    },
  };
  return { services, batches, reads, claimed, sent };
}

// Hold the acknowledgement after evaluating the RPC. A delayed commit may
// already own the reservation, while a delayed read cannot start a claim.
for (const step of [
  "expire_campaign_batches",
  "list_pending_campaign_batches",
  "read_pending_campaign_inputs",
  "read_campaign_queue",
  "commit_campaign_batch",
]) {
  test(`a stalled ${step} cannot block the scheduler or dispatch a late result`, async () => {
    const control = new AbortController();
    const gate = Promise.withResolvers();
    const { services, batches, claimed, sent } = scheduledWork(control, null, {
      name: step,
      release: gate.promise,
      timeoutMs: 35,
    });
    const run = runCampaignScheduler(services);
    const fallback = setTimeout(gate.resolve, 1500);
    try {
      const { value } = await run.next();
      const expiry = step === "expire_campaign_batches";
      const discovery = step === "list_pending_campaign_batches";
      assert.equal(value.expiryFailed, expiry);
      assert.equal(value.discoveryFailed, discovery);
      assert.equal(value.batchErrors, expiry || discovery ? 0 : 1);
      assert.equal(value.inspected, discovery ? 0 : 2);
      const both = batches.map((b) => b.quoteId);
      const expected = discovery ? [] : expiry ? both : both.slice(1);
      assert.equal(value.accepted, expected.length);
      assert.deepEqual(sent, expected);
      gate.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(claimed, step === "commit_campaign_batch" ? both : expected);
      assert.deepEqual(sent, expected);
      assert.equal(getEventListeners(control.signal, "abort").length, 0);
      if (discovery) {
        const retry = await run.next();
        assert.equal(retry.value.accepted, 2);
        assert.deepEqual(sent, both);
      }
    } finally {
      clearTimeout(fallback);
      gate.resolve();
      await run.return();
    }
  });
}

test("shutdown interrupts polling and stalled reads without continuing to a claim", async () => {
  for (const name of [
    "expire_campaign_batches",
    "list_pending_campaign_batches",
    "read_pending_campaign_inputs",
    "read_campaign_queue",
  ]) {
    const control = new AbortController();
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { services, claimed, sent } = scheduledWork(control, null, {
      name,
      release: gate.promise,
      started: started.resolve,
      timeoutMs: 30000,
    });
    const run = runCampaignScheduler(services);
    const next = run.next();
    await started.promise;
    control.abort();
    const fallback = setTimeout(() => gate.resolve("stalled"), 1500);
    try {
      const { value } = await next;
      const startedBatch = Number(name.startsWith("read_"));
      assert.equal(value.batchErrors, startedBatch);
      assert.equal(value.inspected, startedBatch);
      assert.equal(value.expiryFailed, name === "expire_campaign_batches");
      assert.equal(value.discoveryFailed, name === "list_pending_campaign_batches");
      assert.equal((await run.next()).done, true);
      gate.resolve("released");
      assert.equal(await gate.promise, "released");
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual([claimed, sent], [[], []]);
      assert.equal(getEventListeners(control.signal, "abort").length, 0);
    } finally {
      clearTimeout(fallback);
      gate.resolve();
      await run.return();
    }
  }
});

for (const check of ["verify", "resolveLink"]) {
  test(`late ${check} cannot claim a reservation or block the next scheduled send`, async () => {
    const control = new AbortController();
    const { services, batches, reads, claimed, sent } = scheduledWork(control);
    const original = services.eligibility[check];
    let release, firstSignal;
    const delayed = new Promise((resolve) => {
      release = resolve;
    });
    let calls = 0;
    services.eligibility[check] = async (request, signal) => {
      if (++calls === 1) {
        firstSignal = signal;
        await delayed; // Simulate a provider ignoring cancellation.
      }
      return original(request);
    };
    const run = runCampaignScheduler(services);
    const { value } = await run.next();
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(value.batchErrors, 1);
    assert.equal(value.accepted, 1);
    assert.equal(firstSignal.aborted, true);
    assert.equal(calls, 2);
    assert.equal(reads.includes(batches[0].quoteId), false);
    assert.deepEqual(claimed, [batches[1].quoteId]);
    assert.deepEqual(sent, claimed);
    assert.equal(getEventListeners(control.signal, "abort").length, 0);
    await run.return();
  });
}

test("shutdown interrupts the pending eligibility check before claim", async () => {
  const control = new AbortController();
  const { services, reads, claimed, sent } = scheduledWork(control);
  let stopped;
  services.eligibility.verify = async (_, signal) => {
    control.abort();
    stopped = signal.aborted;
    return new Promise(() => {});
  };
  const run = runCampaignScheduler(services);
  assert.equal((await run.next()).value.inspected, 1);
  assert.equal((await run.next()).done, true);
  assert.equal(stopped, true);
  assert.deepEqual([reads, claimed, sent], [[], [], []]);
  assert.equal(getEventListeners(control.signal, "abort").length, 0);
});

test("shutdown before commit skips the claim, while an in-flight commit finishes handoff", async () => {
  for (const phase of ["read_campaign_queue", "commit_campaign_batch"]) {
    const control = new AbortController();
    const { services, batches, claimed, sent } = scheduledWork(control, phase);
    const run = runCampaignScheduler(services);
    const { value } = await run.next();
    const expected = phase === "commit_campaign_batch" ? [batches[0].quoteId] : [];
    assert.equal(value.inspected, 1);
    assert.equal(value.accepted, expected.length);
    assert.deepEqual(claimed, expected);
    assert.deepEqual(sent, expected);
    assert.equal((await run.next()).done, true);
  }
});

test("stopping mid-batch finishes binding the claim but never starts the next reservation", async () => {
  const control = new AbortController();
  const seen = [];
  const bound = [];
  const key = JSON.stringify(["event", "campaign", "group", 1]);
  const services = options(control, {
    pending: async () => [reservation("one"), reservation("two")],
    async resumePending({ quoteId }) {
      seen.push(quoteId);
      return {
        queue: {
          eventId: "event",
          campaignId: "campaign",
          senderId: "sender",
          senderSource: "couple",
        },
        claims: [
          {
            key,
            quoteId,
            guestId: "group",
            attempt: 1,
            status: "queued",
            claimed: true,
            providerMessageId: null,
            expiresAtMs: Date.now() + 60000,
          },
        ],
        messages: [
          {
            key,
            guestId: "group",
            senderId: "sender",
            body: "private",
            phone: "private",
            linkExpiresAtMs: Date.now() + 60000,
          },
        ],
      };
    },
    async recordClaim(_event, _campaign, job, receipt) {
      bound.push([job.key, receipt.kind]);
      return true;
    },
  });
  services.batchSize = 2;
  services.transport.submit = async () => {
    control.abort();
    return { kind: "accepted", providerMessageId: "wamid.synthetic" };
  };
  const run = runCampaignScheduler(services);
  assert.equal((await run.next()).value.accepted, 1);
  assert.equal((await run.next()).done, true);
  assert.deepEqual(seen, ["one"]);
  assert.deepEqual(bound, [[key, "accepted"]]);
});

test("an idle worker stops without another poll or a lingering timer", async () => {
  const control = new AbortController();
  let reads = 0;
  const services = options(control, {
    pending: async () => {
      reads++;
      return [];
    },
  });
  services.pollIntervalMs = 60000;
  const run = runCampaignScheduler(services);
  assert.equal((await run.next()).value.inspected, 0);
  const waiting = run.next();
  control.abort();
  assert.equal((await waiting).done, true);
  assert.equal(reads, 1);
  assert.equal(getEventListeners(control.signal, "abort").length, 0);
});
