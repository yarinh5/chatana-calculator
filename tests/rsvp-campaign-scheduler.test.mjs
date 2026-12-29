import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { runCampaignScheduler } from "../supabase/functions/_shared/rsvp-campaign-scheduler.ts";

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
