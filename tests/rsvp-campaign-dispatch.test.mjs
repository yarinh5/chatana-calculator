import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { createCampaignDispatcher } from "../supabase/functions/_shared/rsvp-campaign-dispatch.ts";

function claimBatch(size) {
  const eventId = randomUUID(),
    campaignId = randomUUID(),
    senderId = randomUUID(),
    quoteId = randomUUID();
  const claims = Array.from({ length: size }, (_, i) => {
    const guestId = randomUUID(),
      attempt = i === 0 ? 2 : 1;
    return {
      guestId,
      attempt,
      quoteId,
      key: JSON.stringify([eventId, campaignId, guestId, attempt]),
      expiresAtMs: Date.now() + 60000,
      claimed: true,
      status: "queued",
      providerMessageId: null,
    };
  });
  const messages = claims.map(({ key, guestId }, index) => ({
    key,
    guestId,
    senderId,
    phone: "+97250000000" + index,
    linkExpiresAtMs: Date.now() + 60000,
    body: "Private synthetic " + index,
    template: "Private synthetic $שם_פרטי",
    parameters: [String(index)],
  }));
  return {
    queue: {
      eventId,
      campaignId,
      senderId,
      senderSource: "couple",
      cancelled: false,
      jobs: claims,
    },
    claims,
    messages,
  };
}

function fixture(batch, submit, record = () => true, settings = {}, checks = {}) {
  const submissions = [],
    writes = [];
  const session = { actorId: randomUUID() };
  const policy = {
    async authorizedPhone({ guestId }) {
      return batch?.messages.find((m) => m.guestId === guestId)?.phone ?? null;
    },
    ...checks,
  };
  const worker = createCampaignDispatcher(
    {
      confirmDraft: async () => batch,
      resumePending: async () => batch,
      canSubmit: async () => true,
      async recordClaim(event, campaign, job, value) {
        writes.push({ event, campaign, job, value });
        return record(job, value);
      },
    },
    {
      concurrency: 2,
      timeoutMs: 1000,
      ...settings,
      async submit(message, signal) {
        submissions.push(message.attemptKey);
        return submit(message, signal);
      },
    },
  );
  const dispatcher = {
    confirmDraft: () => worker.confirmDraft(session, {}, policy),
    resumePending: () => worker.resumePending(session, policy, Date.now()),
  };
  return { dispatcher, submissions, writes };
}

test("a waiting invitation must still have consent and a live personal link at submission", async () => {
  for (const path of ["confirmDraft", "resumePending"]) {
    const batch = claimBatch(5);
    const [first, revoked, expired, unavailable, last] = batch.messages;
    let advanced = false;
    const { dispatcher, submissions, writes } = fixture(
      batch,
      async () => {
        advanced = true;
        expired.linkExpiresAtMs = Date.now() - 1;
        return { kind: "accepted", providerMessageId: randomUUID() };
      },
      undefined,
      { concurrency: 1 },
      {
        async authorizedPhone({ guestId }) {
          if (advanced && guestId === revoked.guestId) return null;
          if (advanced && guestId === unavailable.guestId) throw Error("unavailable");
          return batch.messages.find((item) => item.guestId === guestId).phone;
        },
      },
    );
    const report = await dispatcher[path]();
    assert.deepEqual(report, { accepted: 2, rejected: 3, unresolved: 0 });
    assert.deepEqual(submissions, [first.key, last.key]);
    assert.deepEqual(
      writes.map((row) => row.value.kind),
      ["accepted", "rejected", "rejected", "rejected", "accepted"],
    );
  }
});

test("late or changed authorization cannot reach transport or use a different destination", async () => {
  const batch = claimBatch(2);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const { dispatcher, submissions, writes } = fixture(
    batch,
    () => assert.fail("unauthorized"),
    undefined,
    { timeoutMs: 20 },
    {
      async authorizedPhone(request) {
        return request.guestId === batch.claims[0].guestId ? pending : batch.messages[0].phone;
      },
    },
  );
  assert.deepEqual(await dispatcher.resumePending(), { accepted: 0, rejected: 2, unresolved: 0 });
  release(batch.messages[0].phone);
  await wait(1);
  assert.deepEqual(submissions, []);
  assert.deepEqual(
    writes.map((row) => row.value.kind),
    ["rejected", "rejected"],
  );
});

test("immediate handoff binds out-of-order replies to the correct attempt and sender", async () => {
  const batch = claimBatch(5);
  const { eventId, campaignId, senderId } = batch.queue;
  const claims = [...batch.claims];
  batch.claims.reverse();
  let busy = 0,
    peak = 0;
  const { dispatcher, submissions, writes } = fixture(batch, async (message) => {
    busy++;
    peak = Math.max(busy, peak);
    const index = claims.findIndex((c) => c.key === message.attemptKey);
    assert.equal(message.quoteId, claims[index].quoteId);
    assert.equal(message.senderSource, "couple");
    assert.equal(message.senderId, senderId);
    assert.equal(message.phone, batch.messages[index].phone);
    assert.equal(message.body, batch.messages[index].body);
    assert.equal(message.template, batch.messages[index].template);
    assert.deepEqual(message.parameters, batch.messages[index].parameters);
    await wait(index === 0 ? 25 : 1);
    busy--;
    return index === 1
      ? { kind: "rejected" }
      : { kind: "accepted", providerMessageId: "provider-" + index };
  });
  assert.deepEqual(await dispatcher.confirmDraft(), { accepted: 4, rejected: 1, unresolved: 0 });
  assert.equal(submissions.length, 5);
  assert.equal(new Set(submissions).size, 5);
  assert.equal(peak, 2);
  assert.equal(writes.length, 5);
  for (const { event, campaign, job, value } of writes) {
    assert.equal(event, eventId);
    assert.equal(campaign, campaignId);
    const index = claims.indexOf(job);
    assert.notEqual(index, -1);
    assert.deepEqual(
      value,
      index === 1
        ? { kind: "rejected" }
        : { kind: "accepted", providerMessageId: "provider-" + index },
    );
  }
});

test("ambiguous replies never become failures or retries and do not block other recipients", async () => {
  const batch = claimBatch(8);
  const replies = [
    null,
    { kind: "timeout" },
    { kind: "accepted", providerMessageId: "" },
    { kind: "accepted", providerMessageId: "bad id" },
    { kind: "accepted", providerMessageId: "bad\0id" },
    { kind: "accepted", providerMessageId: "a".repeat(513) },
    { kind: "rejected", providerMessageId: "ambiguous" },
    { kind: "accepted", providerMessageId: "wamid.ok" },
  ];
  const { dispatcher, writes, submissions } = fixture(batch, ({ body }) => {
    const reply = replies[Number(body.at(-1))];
    if (!reply) throw Error("secret transport response");
    return reply;
  });
  assert.deepEqual(await dispatcher.resumePending(), { accepted: 1, rejected: 0, unresolved: 7 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].job.key, batch.messages[7].key);
  assert.equal(submissions.length, 8);
});

test("a late reply after abort cannot be bound or trigger another submission", async () => {
  let aborted = false;
  const { dispatcher, writes, submissions } = fixture(
    claimBatch(2),
    async ({ body }, signal) => {
      if (body.endsWith("0")) {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await wait(40);
      }
      return { kind: "accepted", providerMessageId: "provider-" + body.at(-1) };
    },
    undefined,
    { timeoutMs: 10, concurrency: 1 },
  );
  assert.deepEqual(await dispatcher.resumePending(), { accepted: 1, rejected: 0, unresolved: 1 });
  await wait(60);
  assert.equal(aborted, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value.providerMessageId, "provider-1");
  assert.equal(submissions.length, 2);
});

test("an unconfirmed database binding is not an acceptance or a reason to resend", async () => {
  const { dispatcher, writes, submissions } = fixture(
    claimBatch(3),
    () => ({
      kind: "accepted",
      providerMessageId: "duplicate",
    }),
    () => {
      if (writes.length === 1) return true;
      if (writes.length === 2) return false;
      throw Error("unknown storage outcome");
    },
  );
  assert.deepEqual(await dispatcher.confirmDraft(), { accepted: 1, rejected: 0, unresolved: 2 });
  assert.equal(writes.length, 3);
  assert.equal(submissions.length, 3);
});

for (const path of ["confirmDraft", "resumePending"]) {
  test(
    path + " moves past a stalled acceptance, rejection or withdrawn consent without replay",
    async () => {
      const batch = claimBatch(4);
      const [accepted, rejected, revoked, last] = batch.messages;
      const held = batch.messages.slice(0, 3).map(() => Promise.withResolvers());
      const { dispatcher, writes, submissions } = fixture(
        batch,
        ({ attemptKey }) =>
          attemptKey === rejected.key
            ? { kind: "rejected" }
            : { kind: "accepted", providerMessageId: "provider-" + submissions.length },
        (job) => held[batch.claims.indexOf(job)]?.promise ?? true,
        { concurrency: 1, timeoutMs: 20 },
        {
          async authorizedPhone({ guestId }) {
            return guestId === revoked.guestId
              ? null
              : batch.messages.find((m) => m.guestId === guestId).phone;
          },
        },
      );
      const expected = { accepted: 1, rejected: 0, unresolved: 3 };
      const fallback = setTimeout(() => held.forEach((entry) => entry.resolve(true)), 1000);
      try {
        const report = await dispatcher[path]();
        assert.deepEqual(report, expected);
        assert.deepEqual(submissions, [accepted.key, rejected.key, last.key]);
        assert.deepEqual(
          writes.map(({ value }) => value.kind),
          ["accepted", "rejected", "rejected", "accepted"],
        );
        held[0].resolve(true);
        held[1].reject(Error("late storage failure"));
        held[2].resolve(false);
        await wait(1);
        assert.deepEqual(report, expected);
        assert.equal(submissions.length, 3);
        assert.equal(writes.length, 4);
      } finally {
        clearTimeout(fallback);
        held.forEach((entry) => entry.resolve(false));
      }
    },
  );
}

test("empty, cancelled and inconsistent claims do not release personal data", async () => {
  for (const mutate of [
    (p) => {
      p.queue.cancelled = true;
    },
    (p) => {
      p.messages[1].senderId = randomUUID();
    },
    (p) => {
      p.messages[1].guestId = p.messages[0].guestId;
    },
    (p) => {
      p.messages[1] = p.messages[0];
    },
    (p) => {
      p.claims[1].claimed = false;
    },
    (p) => {
      p.claims[1].providerMessageId = "bound";
    },
    (p) => {
      p.claims[1].attempt++;
    },
    (p) => {
      p.messages.pop();
    },
  ]) {
    const batch = claimBatch(2);
    mutate(batch);
    const { dispatcher, submissions } = fixture(batch, () => {});
    await assert.rejects(dispatcher.confirmDraft(), /Invalid campaign handoff/);
    assert.deepEqual(submissions, []);
  }
  for (const result of [null, { ...claimBatch(2), claims: [], messages: [] }]) {
    const { dispatcher, submissions } = fixture(result, () => {});
    assert.deepEqual(await dispatcher.resumePending(), { accepted: 0, rejected: 0, unresolved: 0 });
    assert.deepEqual(submissions, []);
  }
});

test("a batch cannot start another submission once its quote has expired", async () => {
  const batch = claimBatch(2);
  batch.claims[1].expiresAtMs = Date.now() - 1;
  const { dispatcher, writes, submissions } = fixture(batch, () => ({
    kind: "accepted",
    providerMessageId: "ok",
  }));
  assert.deepEqual(await dispatcher.resumePending(), { accepted: 1, rejected: 1, unresolved: 0 });
  assert.deepEqual(submissions, [batch.claims[0].key]);
  assert.deepEqual(writes.find((w) => w.job === batch.claims[1]).value, { kind: "rejected" });
});
