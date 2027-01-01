// Run with: node --experimental-strip-types tests/local-campaign-queue.mjs <wedding-os-qa directory>
// Requires the pending queue SQL in the isolated localhost stack. No provider requests.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { localCampaignStack } from "./campaign-local-stack.mjs";
import { runCampaignScheduler } from "../supabase/functions/_shared/rsvp-campaign-scheduler.ts";
import { createCampaignDispatcher } from "../supabase/functions/_shared/rsvp-campaign-dispatch.ts";
import { createWhatsAppTemplateTransport } from "../supabase/functions/_shared/rsvp-campaign-whatsapp.ts";
import { setTimeout as wait } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";
import { signedStatusCallback } from "./campaign-status-fixture.mjs";
import { checkSavedAudience } from "./campaign-draft-scenarios.mjs";
import { plannedCampaignInstant } from "../src/lib/rsvp-campaign.ts";
import { summarizeCampaignQueue } from "../supabase/functions/_shared/rsvp-campaign-queue.ts";

const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, db } = localCampaignStack(process.argv[2]);
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const anon = createClient(API_URL, ANON_KEY, options);
const origin = "https://wedding.example.test";
const users = [];
const client = () => createClient(API_URL, ANON_KEY, options);
const store = createCampaignStore(service, origin);
function sql(statement) {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      db,
      "psql",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    { input: statement, encoding: "utf8" },
  ).trim();
}
function ok({ error, data }) {
  if (error) throw Error("Local fixture failed: " + (error.code ?? "") + " " + error.message);
  return data;
}
async function account() {
  const email = "qa-store-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = ok(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  users.push(user.id);
  const c = client();
  ok(await c.auth.signInWithPassword({ email, password }));
  const { id } = ok(await c.from("events").select("id").eq("owner_id", user.id).single());
  assert.equal(
    sql("select count(*) from public.events where id='" + id + "' and owner_id='" + user.id + "'"),
    "1",
  );
  return { c, actor: user.id, eid: id };
}

async function checkBulkReceipts(owner, quote, messages, otherSenderId) {
  const { eid } = owner;
  const ids = messages.map((message) => message.providerMessageId);
  const callback = signedStatusCallback(store, quote.senderId);
  const count = async () => summarizeCampaignQueue(await store.load(eid, quote.campaignId)).counts;
  const previous = () => store.previousInvitations({ eventId: eid, actorId: owner.actor });
  const updates = ids.map((id, i) => [id, ["sent", "delivered", "read", "failed"][i % 4]]);
  assert.equal(await callback(updates, false), 401);
  assert.equal(await signedStatusCallback(store, otherSenderId)(updates), 200);
  assert.equal((await count()).queued, 100);
  const historyStatus = async () =>
    (await store.history({ eventId: eid, actorId: owner.actor })).find(
      (row) => row.quoteId === quote.quoteId,
    )?.status;
  assert.deepEqual((await historyStatus()).queuedBreakdown, {
    scheduled: 0,
    unconfirmed: 0,
    accepted: 100,
  });
  assert.deepEqual(
    (await previous()).sort(),
    messages.map((m) => m.guestId).sort(),
    "Accepted messages awaiting a provider receipt must not be invited again",
  );
  const codes = await Promise.all([
    callback(updates),
    callback([...updates].reverse()),
    callback(updates),
  ]);
  assert.deepEqual(codes, [200, 200, 200]);
  const expected = { queued: 0, sent: 25, delivered: 25, read: 25, failed: 25, cancelled: 0 };
  assert.deepEqual(await count(), expected);
  assert.deepEqual(
    (await previous()).sort(),
    messages
      .filter((_, i) => updates[i][1] !== "failed")
      .map((m) => m.guestId)
      .sort(),
    "Only sent, delivered and read groups are excluded after definitive receipts",
  );
  // Duplicate and late receipts must leave both status and timestamp unchanged.
  const versions = () =>
    sql(`select string_agg(updated_at::text,',' order by guest_id)
    from private.rsvp_campaign_attempts where campaign_id='${quote.campaignId}'`);
  const prior = versions();
  assert.equal(await callback([...updates, ...ids.map((id) => [id, "sent"])]), 200);
  assert.equal(versions(), prior);
  const finalStatus = await historyStatus();
  assert.deepEqual(finalStatus.counts, expected);
  assert.deepEqual(finalStatus.queuedBreakdown, { scheduled: 0, unconfirmed: 0, accepted: 0 });
  assert.equal(
    sql(`select count(*) from public.guest_rsvps rv
    join public.guests g on g.id=rv.guest_id where g.event_id='${eid}'`),
    "0",
  );
  console.log(
    "PASS signed callbacks for 100 jobs, concurrent duplicates, sender isolation and history without RSVP changes",
  );
}

function capacity(eid, n) {
  const id = randomUUID();
  sql(
    "insert into private.rsvp_campaign_capacity(id,event_id,granted,remaining) values ('" +
      id +
      "','" +
      eid +
      "'," +
      n +
      "," +
      n +
      ");",
  );
  return id;
}
function remaining(id) {
  return Number(sql("select remaining from private.rsvp_campaign_capacity where id='" + id + "'"));
}
function confirmation(q) {
  return {
    confirmed: true,
    quoteId: q.quoteId,
    recipientCount: q.targets.length,
    totalMinor: q.totalMinor,
    currency: q.currency,
  };
}
async function issue(c, guestId) {
  const [link] = ok(await c.rpc("issue_guest_rsvp_link", { _guest_id: guestId }));
  return {
    issuedForGuestId: guestId,
    url: origin + "/rsvp/" + link.token,
    active: true,
    expiresAtMs: Date.parse(link.expires_at),
  };
}
async function audience({ c, eid }, n, { deferLinks = false, offset = 0, groupSize = 1 } = {}) {
  const recipients = [];
  for (let i = offset; i < offset + n; i++) {
    const phone = "+97250" + (1000000 + i);
    const [guest] = ok(
      await c.rpc("create_workspace_guest", {
        _event_id: eid,
        _full_name: "QA family " + i,
        _phone: phone,
        _group_size: groupSize,
      }),
    );
    const firstName = i % 2 === 0 ? "דנה" : "אור";
    ok(
      await c.rpc("set_workspace_guest_recipient_name", {
        _event_id: eid,
        _guest_id: guest.id,
        _expected_phone: phone,
        _first_name: firstName,
      }),
    );
    const link = deferLinks ? null : await issue(c, guest.id);
    recipients.push({
      eventId: eid,
      guestId: guest.id,
      revision: randomUUID(),
      fullName: "QA family " + i,
      firstName,
      phone,
      consentedPhone: phone,
      rsvpStatus: "awaiting",
      lastInvitationSentAt: null,
      side: null,
      category: null,
      rsvpLink: link ? { ...link, eventId: eid } : null,
    });
  }
  return recipients;
}
const template = "שלום $שם_פרטי $קישור";
const variables = { coupleNames: "", venueName: "", weddingDate: "" };
async function scenario(
  owner,
  recipients,
  source = "central",
  selectionKind = "manual",
  content = { template, ...variables },
) {
  const { c, eid } = owner;
  const { template: text, ...fields } = content;
  const previous = ok(await c.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eid }))[0];
  const [draft] = ok(
    await c.rpc("save_workspace_rsvp_campaign_draft", {
      _event_id: eid,
      _expected_version: previous?.version ?? null,
      _draft: {
        selectionKind,
        category: "",
        side: "משותף",
        manualGuestIds:
          selectionKind === "manual" || selectionKind.startsWith("manual_")
            ? recipients.map((r) => r.guestId)
            : [],
        senderSource: source,
        ...content,
      },
    }),
  );
  const scope = {
    eventId: eid,
    campaignId: randomUUID(),
    draftVersion: draft.version,
    senderSource: source,
    senderId: randomUUID(),
  };
  const quote = {
    ...scope,
    quoteId: randomUUID(),
    scheduledAtMs: Date.now() - 1000,
    expiresAtMs: Date.now() + 120000,
    totalMinor: 123,
    currency: "ILS",
    targets: recipients.map(({ guestId, revision, rsvpLink }) => ({
      guestId,
      revision,
      attempt: 1,
      ...(rsvpLink === null ? { issueOnClaim: true } : {}),
    })),
  };
  const current = {
    ...scope,
    recipients: [...recipients].reverse(),
    template: text,
    variables: { ...fields, weddingDate: fields.weddingDate.split("-").reverse().join("/") },
    canSend: true,
    senderReady: true,
    templateAllowed: true,
    remainingMessages: recipients.length,
  };
  return { quote, current };
}
function plan(owner, cap, { quote, current }, now = Date.now()) {
  return store.plan(owner.actor, cap, quote, confirmation(quote), current, now);
}
async function race(n, fn) {
  return Promise.all(Array.from({ length: n }, () => fn()));
}
async function checkConcurrentApprovals() {
  const owner = await account();
  const batch = await scenario(owner, await audience(owner, 1, { deferLinks: true }));
  const cap = capacity(owner.eid, 1);
  const before = batch.quote.scheduledAtMs - 1;
  for (let round = 0; round < 8; round++) {
    batch.quote.campaignId = batch.current.campaignId = randomUUID();
    batch.quote.quoteId = randomUUID();
    const results = await race(5, () => plan(owner, cap, batch, before));
    assert.ok(results.every((r) => !r.messages.length && r.queue.jobs.length === 1));
    assert.equal(remaining(cap), 0);
    assert.equal(await store.cancel(owner.eid, batch.quote.campaignId), true);
    assert.equal(remaining(cap), 1);
  }
  console.log("PASS eight simultaneous approval races, one reservation and one refund per round");
}
async function rejected(p) {
  await assert.rejects(p, /Campaign storage failed: commit_campaign_batch/);
}
function linkCount(campaignId) {
  return Number(
    sql(`
    select count(distinct l.id) from public.guest_rsvp_links l
    join private.rsvp_campaign_attempts a on a.guest_id = l.guest_id
    where a.campaign_id = '${campaignId}'
  `),
  );
}
async function historyBlock(owner, pending) {
  const rows = await store.history({ eventId: owner.eid, actorId: owner.actor });
  const entry = rows.find((row) => row.quoteId === pending.quoteId);
  assert.ok(entry);
  assert.equal(entry.status.claimed, false);
  return entry.blockedBy;
}
async function groupsNeedingReview(owner, approval) {
  const entry = (await store.history({ eventId: owner.eid, actorId: owner.actor })).find(
    (row) => row.quoteId === approval.quoteId,
  );
  const rows = await store.deliveryDetails(
    { eventId: owner.eid, actorId: owner.actor, draftVersion: entry.draftVersion },
    approval.quoteId,
  );
  assert.equal(rows.length, entry.status.recipients);
  return rows.filter((row) => row.needsReview).map((row) => row.guestId);
}
async function reserve(owner, batch) {
  const cap = capacity(owner.eid, batch.quote.targets.length);
  const booking = await plan(owner, cap, batch, batch.quote.scheduledAtMs - 1);
  assert.equal(booking.messages.length, 0);
  assert.equal(booking.claims.length, 0);
  assert.equal(remaining(cap), 0);
  const pending = (await store.pending()).find((row) => row.quoteId === batch.quote.quoteId);
  assert.ok(pending);
  return pending;
}
async function scheduleForRestart(owner, recipients) {
  const batch = await scenario(owner, recipients);
  const pending = await reserve(owner, batch);
  return { pending, checks: { ...batch.current, remainingMessages: 0 } };
}
function resume({ pending, checks }) {
  // The worker only gets the database pointer and fresh eligibility checks.
  const worker = createCampaignStore(createClient(API_URL, SERVICE_ROLE_KEY, options), origin);
  return worker.resume(pending, structuredClone(checks), Date.now());
}
function restart(pending, policy) {
  const worker = createCampaignStore(createClient(API_URL, SERVICE_ROLE_KEY, options), origin);
  return worker.resumePending(pending, policy, Date.now());
}
function consentEvidence(people) {
  // Synthetic policy evidence comes from the fixtures, not the worker's request.
  return people.map(({ guestId, consentedPhone }) => ({ guestId, consentedPhone })).reverse();
}
function policyFor(consents, patch = {}) {
  return {
    async authorizedPhone({ guestId }) {
      return consents.find((row) => row.guestId === guestId)?.consentedPhone ?? null;
    },
    async verify({ quoteId, senderId }) {
      return {
        quoteId,
        senderId,
        canSend: true,
        senderReady: true,
        templateAllowed: true,
        consents,
        ...patch,
      };
    },
  };
}
async function verifyPublicLink(token, guest) {
  const { data, error } = await anon.rpc("get_public_rsvp", { _token: token });
  assert.ok(
    !error &&
      data?.length === 1 &&
      data[0].link_status === "active" &&
      data[0].can_submit &&
      data[0].guest_name === guest.fullName,
    "The public link must open only its intended invitation group",
  );
}
async function checkDeferredLinks(owner) {
  const { c, eid } = owner;
  const group = await audience(owner, 3, { deferLinks: true, offset: 100 });
  const cancelled = await scheduleForRestart(owner, group);
  assert.equal(await store.cancel(eid, cancelled.pending.campaignId), true);
  assert.equal((await resume(cancelled))?.messages.length ?? 0, 0);
  assert.ok((await restart(cancelled.pending, policyFor(consentEvidence(group)))) === null);
  assert.equal(linkCount(cancelled.pending.campaignId), 0);
  assert.equal(remaining(cancelled.pending.capacityId), group.length);

  // Another editor issues a link after reservation. Never revoke that invitation
  // or issue links to just the unaffected groups.
  const stale = await scheduleForRestart(owner, group);
  const external = await issue(c, group[1].guestId);
  await rejected(resume(stale));
  assert.equal(await historyBlock(owner, stale.pending), "recipients");
  assert.deepEqual(await groupsNeedingReview(owner, stale.pending), [group[1].guestId]);
  assert.equal(linkCount(stale.pending.campaignId), 1);
  await verifyPublicLink(external.url.split("/").at(-1), group[1]);
  const unchanged = await store.load(eid, stale.pending.campaignId);
  assert.ok(unchanged.jobs.every((job) => !job.claimed));
  assert.equal(await store.cancel(eid, stale.pending.campaignId), true);

  group[1].rsvpLink = { ...external, eventId: eid };
  const mixed = await scheduleForRestart(owner, group);
  assert.equal(await historyBlock(owner, mixed.pending), null);
  assert.equal(linkCount(mixed.pending.campaignId), 1);
  const noProof = structuredClone(mixed);
  noProof.checks.recipients.find((row) => row.guestId === group[1].guestId).rsvpLink = null;
  await assert.rejects(resume(noProof), /Recipient, consent or RSVP link unavailable/);
  const policy = policyFor(consentEvidence(group));
  await assert.rejects(restart(mixed.pending, policy));
  await assert.rejects(restart(mixed.pending, { ...policy, resolveLink: async () => null }));
  assert.equal(linkCount(mixed.pending.campaignId), 1);
  const result = await resume(mixed);
  assert.equal(result.messages.length, group.length);
  assert.equal(linkCount(mixed.pending.campaignId), group.length);
  const preserved = result.messages.find((m) => m.guestId === group[1].guestId);
  assert.ok(preserved?.body.endsWith(" " + external.url), "Existing link must be reused");
  const [next] = await audience(owner, 1, { deferLinks: true, offset: 104 });
  const pair = [group[1], next];
  const pending = await reserve(owner, await scenario(owner, pair));
  const originalId = sql(
    `select id from public.guest_rsvp_links where guest_id='${group[1].guestId}' and revoked_at is null`,
  );
  const resolved = await restart(pending, {
    ...policyFor(consentEvidence(pair)),
    resolveLink: async ({ eventId, guestId, linkId }) =>
      eventId === eid && guestId === group[1].guestId && linkId === originalId
        ? external.url
        : null,
  });
  assert.equal(resolved.messages.length, pair.length);
  assert.equal(linkCount(pending.campaignId), pair.length);
  assert.ok(
    resolved.messages
      .find((m) => m.guestId === group[1].guestId)
      ?.body.endsWith(" " + external.url),
  );
  await verifyPublicLink(external.url.split("/").at(-1), group[1]);
  console.log("PASS deferred cancellation, intervening issuance and mixed personal links");

  const protectedRun = await scheduleForRestart(
    owner,
    await audience(owner, 1, { deferLinks: true, offset: 150 }),
  );
  const pendingId = protectedRun.pending.campaignId;
  const wrongOrigin = createCampaignStore(service, "https://other.example.test");
  await rejected(wrongOrigin.resume(protectedRun.pending, protectedRun.checks, Date.now()));
  const noApproval = structuredClone(protectedRun);
  delete noApproval.pending.confirmation;
  await assert.rejects(resume(noApproval), /confirmation/);
  const wrongPrice = structuredClone(protectedRun);
  wrongPrice.pending.confirmation.totalMinor += 1;
  await assert.rejects(resume(wrongPrice), /confirmation/);
  const noConsent = structuredClone(protectedRun);
  noConsent.checks.recipients[0].consentedPhone = null;
  await assert.rejects(resume(noConsent), /Recipient, consent or RSVP link unavailable/);
  assert.equal(linkCount(pendingId), 0);
  const lostResponse = createCampaignStore(
    {
      rpc: async (name, params) => {
        const res = await service.rpc(name, params);
        if (name === "commit_campaign_batch" && res.data?.committed === true)
          throw Error("Lost link response");
        return res;
      },
    },
    origin,
  );
  await rejected(lostResponse.resume(protectedRun.pending, protectedRun.checks, Date.now()));
  assert.equal(linkCount(pendingId), 1);
  assert.equal((await resume(protectedRun))?.messages.length ?? 0, 0);
  assert.equal(linkCount(pendingId), 1);
  console.log(
    "PASS original confirmation, origin, consent recheck and no reissue after lost response",
  );
}

async function checkWorkerGuards(owner) {
  const { eid, c, actor } = owner;
  const people = await audience(owner, 2, { deferLinks: true, offset: 160 });
  const pending = await reserve(owner, await scenario(owner, people));
  const consents = consentEvidence(people);
  const [a, b] = consents;
  const approved = policyFor(consents);
  let called = 0;
  const observed = {
    async verify(request) {
      called++;
      return approved.verify(request);
    },
  };
  const changed = structuredClone(pending);
  changed.confirmation.totalMinor++;
  await assert.rejects(restart(changed, observed));
  await assert.rejects(restart({ ...pending, actorId: randomUUID() }, observed));
  sql(`update public.profiles set is_active=false where id='${actor}'`);
  try {
    await assert.rejects(restart(pending, observed));
  } finally {
    sql(`update public.profiles set is_active=true where id='${actor}'`);
  }
  assert.equal(called, 0, "Do not request eligibility when approval or actor has changed");
  for (const patch of [
    { quoteId: randomUUID() },
    { senderId: randomUUID() },
    { canSend: false },
    { senderReady: false },
    { templateAllowed: false },
    { consents: [a] },
    { consents: [a, a] },
    { consents: [a, { ...b, consentedPhone: a.consentedPhone }] },
    { consents: [a, { ...b, guestId: randomUUID() }] },
  ]) {
    await assert.rejects(restart(pending, policyFor(consents, patch)));
  }
  const first = people[0];
  await assert.rejects(
    restart(pending, {
      async verify(request) {
        ok(
          await c.rpc("set_workspace_guest_recipient_name", {
            _event_id: eid,
            _guest_id: first.guestId,
            _expected_phone: first.phone,
            _first_name: "שירה",
          }),
        );
        return observed.verify(request);
      },
    }),
  );
  assert.equal(called, 1, "Change the name while the eligibility check is in progress");
  await assert.rejects(restart(pending, observed));
  assert.equal(called, 1, "A stale recipient must fail before a new policy check");
  assert.equal(await historyBlock(owner, pending), "recipients");
  assert.equal(linkCount(pending.campaignId), 0);
  assert.equal(await store.cancel(eid, pending.campaignId), true);
  assert.equal(remaining(pending.capacityId), people.length);
  console.log(
    "PASS stale approval and actor, incomplete or mismatched consent, identity change during verification",
  );
}

async function checkCampaignDates() {
  const owner = await account();
  const { eid, actor, c } = owner;
  const people = await audience(owner, 1, { deferLinks: true });
  const content = {
    ...variables,
    template: "ניפגש ב־$תאריך_החתונה $קישור",
    weddingDate: "2028-05-19",
  };
  const policy = policyFor(consentEvidence(people));
  const move = async (date) => {
    ok(await c.from("events").update({ wedding_date: date }).eq("id", eid).select("id").single());
  };
  await move("2028-05-18");
  const first = await scenario(owner, people, "central", "manual", content);
  const scope = { actorId: actor, eventId: eid, draftVersion: first.quote.draftVersion };
  const capacityId = capacity(eid, 1);
  const offer = await store.quoteDraft(scope, {
    async quote({ scheduledAtMs }) {
      return {
        quoteId: randomUUID(),
        senderId: randomUUID(),
        capacityId,
        totalMinor: 302,
        currency: "ILS",
        expiresAtMs: scheduledAtMs + 90000,
      };
    },
  });
  await move("2028-05-22");
  const { quoteId, recipientCount, totalMinor, currency } = offer;
  await assert.rejects(
    store.confirmDraft(
      scope,
      { confirmed: true, quoteId, recipientCount, totalMinor, currency },
      policy,
    ),
  );
  assert.equal(remaining(capacityId), 1);

  const pending = await reserve(owner, first);
  const during = {
    ...policy,
    async verify(request) {
      await move(null);
      return policy.verify(request);
    },
  };
  await assert.rejects(restart(pending, during));
  assert.equal(await historyBlock(owner, pending), "draft");
  assert.equal(linkCount(pending.campaignId), 0);
  await assert.rejects(restart(pending, policy));
  assert.equal(await store.cancel(eid, pending.campaignId), true);
  assert.equal(remaining(pending.capacityId), 1);

  const second = await reserve(owner, await scenario(owner, people, "central", "manual", content));
  const claimed = await restart(second, policy);
  const eligible = () => store.canSubmit(actor, eid, second.campaignId, claimed.claims[0]);
  assert.equal(await eligible(), true);
  assert.ok(claimed.messages[0].body.includes("19/05/2028"));
  await move("2028-06-01");
  assert.equal(await eligible(), false);
  const other = await audience(owner, 1, { offset: 40, deferLinks: true });
  const plain = await reserve(owner, await scenario(owner, other));
  await move("2028-06-03");
  assert.equal(await historyBlock(owner, plain), null);
  assert.equal((await restart(plain, policyFor(consentEvidence(other)))).claims.length, 1);
  console.log(
    "PASS wedding date changes block stale offers, worker races and final handoff only for dated messages",
  );
}
async function checkRestartedWorker(owner) {
  const { eid } = owner;
  const people = await audience(owner, 100, { deferLinks: true, offset: 200 });
  const content = {
    template: "שלום $שם_פרטי, $שמות_הזוג · $שם_האולם · $תאריך_החתונה $קישור",
    coupleNames: "אלון ונועה",
    venueName: "גן העמק",
    weddingDate: "2028-04-07",
  };
  const pending = await reserve(owner, await scenario(owner, people, "couple", "all", content));
  const { campaignId, capacityId } = pending;
  const [extra] = await audience(owner, 1, { deferLinks: true, offset: 301 });
  assert.equal(
    await historyBlock(owner, pending),
    null,
    "new groups must not change an existing approval",
  );
  const oldQueue = await store.load(eid, campaignId);
  const approvedIds = new Set(people.map((p) => p.guestId));
  const proof = policyFor(consentEvidence(people));
  const policy = {
    async verify(request) {
      assert.equal(request.eventId, eid);
      assert.equal(request.actorId, owner.actor);
      assert.equal(request.campaignId, campaignId);
      assert.equal(request.quoteId, pending.quoteId);
      assert.equal(request.senderSource, "couple");
      assert.equal(request.senderId, oldQueue.senderId);
      assert.equal(request.template, content.template);
      assert.equal(request.draftVersion, oldQueue.draftVersion);
      assert.equal(request.guestIds.length, approvedIds.size);
      assert.deepEqual(new Set(request.guestIds), approvedIds);
      assert.ok(!("recipients" in request) && !("current" in request));
      assert.ok(!request.guestIds.includes(extra.guestId));
      return proof.verify(request);
    },
  };
  assert.equal(linkCount(campaignId), 0);
  const workers = await race(3, () => restart(pending, policy));
  const winners = workers.filter((response) => response?.messages.length);
  assert.equal(winners.length, 1);
  const [{ messages, claims }] = winners;
  assert.equal(claims.length, people.length);
  assert.equal(workers.flatMap((worker) => worker?.claims ?? []).length, people.length);
  assert.equal(messages.length, people.length);
  assert.equal(new Set(messages.map((m) => m.guestId)).size, people.length);
  assert.equal(linkCount(campaignId), people.length);
  assert.equal(remaining(capacityId), 0);
  const tokens = new Set();
  for (const message of messages) {
    const person = people.find((p) => p.guestId === message.guestId);
    const prefix =
      "שלום " + person.firstName + ", אלון ונועה · גן העמק · 07/04/2028 " + origin + "/rsvp/";
    const token = message.body.slice(prefix.length);
    const expected = [
      person.firstName,
      "אלון ונועה",
      "גן העמק",
      "07/04/2028",
      origin + "/rsvp/" + token,
    ];
    assert.ok(
      message.template === content.template &&
        message.parameters?.length === expected.length &&
        expected.every((value, index) => message.parameters[index] === value),
      "the worker must preserve ordered personal values after restart",
    );
    assert.ok(
      message.phone === person.consentedPhone &&
        message.body.startsWith(prefix) &&
        /^[A-Za-z0-9_-]{43}$/.test(token),
      "Each message must include its recipient's own name, phone and canonical personal link",
    );
    tokens.add(token);
    await verifyPublicLink(token, person);
  }
  assert.equal(tokens.size, people.length);
  assert.ok((await restart(pending, policy)) === null);
  assert.equal(
    sql(`select count(*) from public.guest_rsvp_links where guest_id='${extra.guestId}'`),
    "0",
  );
  assert.equal(linkCount(campaignId), people.length);

  // A verified delivery receipt still belongs to the claimed job, never the RSVP.
  const providerMessageId = "test." + randomUUID();
  assert.equal(
    await store.submission(eid, campaignId, messages[0].key, {
      kind: "accepted",
      providerMessageId,
    }),
    true,
  );
  assert.equal(
    await store.receipt(eid, campaignId, {
      verified: true,
      senderId: oldQueue.senderId,
      providerMessageId,
      status: "delivered",
    }),
    true,
  );
  const queue = await store.load(eid, campaignId);
  assert.equal(queue.jobs.filter((job) => job.status === "delivered").length, 1);
  assert.equal(queue.jobs.find((job) => job.key === messages[0].key)?.status, "delivered");
  assert.equal(
    Number(
      sql(`
      select count(*) from private.rsvp_campaign_attempts a
      join public.guest_rsvp_links l on l.id = a.link_id and l.guest_id = a.guest_id
      left join public.guest_rsvps rv on rv.guest_id = a.guest_id
      where a.campaign_id = '${campaignId}' and l.revoked_at is null and l.expires_at > now()
        and rv.guest_id is null
    `),
    ),
    people.length,
  );
  const persisted = sql(`
    select to_jsonb(d) from public.rsvp_campaign_drafts d where event_id = '${eid}'
    union all select to_jsonb(r) from private.rsvp_campaign_runs r where id = '${campaignId}'
    union all select to_jsonb(b) from private.rsvp_campaign_batches b where campaign_id = '${campaignId}'
    union all select to_jsonb(a) from private.rsvp_campaign_attempts a where campaign_id = '${campaignId}'
    union all select to_jsonb(e) from public.guest_rsvp_events e where event_id = '${eid}';
  `);
  const metadata = JSON.stringify({
    pending,
    workers: workers.map((worker) => ({ claims: worker?.claims, queue: worker?.queue })),
    queue,
  });
  for (const token of tokens) {
    assert.ok(
      !persisted.includes(token) && !metadata.includes(token),
      "RSVP token outside outbound message",
    );
  }
  console.log(
    "PASS 100 unique deferred public links, three fresh workers, receipts and token isolation",
  );
}
// Exercise the same saved-draft path as the browser, including filters whose
// membership can change independently of the draft version.
async function checkDraftFiltersAndSchedule() {
  // Include a group with a partial reply, distinct from people with no response.
  const owner = await account();
  const { eid, actor, c } = owner;
  const people = await audience(owner, 4, { deferLinks: true, groupSize: 2 });
  const [a, b, d, e] = people;
  const capacityId = capacity(eid, people.length);
  const senderId = randomUUID();
  let version = null;
  async function save(selectionKind, extras = {}) {
    const [saved] = ok(
      await c.rpc("save_workspace_rsvp_campaign_draft", {
        _event_id: eid,
        _expected_version: version,
        _draft: {
          selectionKind,
          category: "",
          side: "משותף",
          manualGuestIds: [],
          senderSource: "central",
          template,
          ...variables,
          ...extras,
        },
      }),
    );
    version = saved.version;
    return { actorId: actor, eventId: eid, draftVersion: version };
  }
  const originalLinks = new Map();
  const source = {
    async canResolveLinks({ eventId, links }) {
      return eventId === eid && links.every(({ guestId }) => originalLinks.has(guestId));
    },
    async resolveLink({ eventId, guestId }) {
      return eventId === eid ? (originalLinks.get(guestId) ?? null) : null;
    },
  };
  async function quote(scope, expected, overrides = {}) {
    let ids;
    const reviewed = await store.quoteDraft(
      scope,
      {
        async quote(request) {
          ids = request.guestIds;
          return {
            quoteId: randomUUID(),
            senderId,
            capacityId,
            totalMinor: 207,
            currency: "ILS",
            expiresAtMs: request.scheduledAtMs + 120000,
            ...overrides,
          };
        },
      },
      undefined,
      { source, timeoutMs: 3000 },
    );
    assert.deepEqual(new Set(ids), new Set(expected.map((r) => r.guestId)));
    assert.equal(reviewed.recipientCount, expected.length);
    assert.equal(reviewed.senderSource, "central");
    const { quoteId, recipientCount, totalMinor, currency } = reviewed;
    return {
      scope,
      reviewed,
      approval: { confirmed: true, quoteId, recipientCount, totalMinor, currency },
    };
  }
  const confirm = (q, policy) => store.confirmDraft(q.scope, q.approval, policy);
  const verify = policyFor(consentEvidence(people));
  const bySide = await c.rpc("update_workspace_guest_details", {
    _guest_id: a.guestId,
    _phone: a.phone,
    _side: "כלה",
    _group_category: "חברים",
  });
  ok(bySide);
  ok(
    await c.rpc("update_workspace_guest_details", {
      _guest_id: b.guestId,
      _phone: b.phone,
      _side: "חתן",
    }),
  );
  ok(await c.rpc("mark_guest_rsvp_contact", { _guest_id: a.guestId }));
  ok(await c.rpc("set_guest_rsvp_state", { _guest_id: b.guestId, _status: "confirmed" }));
  ok(await c.rpc("set_guest_rsvp_state", { _guest_id: d.guestId, _status: "declined" }));
  await quote(await save("side", { side: "כלה" }), [a]);
  await quote(await save("side", { side: "חתן" }), [b]);
  await quote(await save("category", { category: "חברים" }), [a]);
  await quote(await save("unanswered"), [a, e]);
  await quote(await save("not_sent"), [b, d, e]);
  await quote(await save("manual_not_sent", { manualGuestIds: [a.guestId, b.guestId] }), [b]);
  const strict = await quote(await save("awaiting_only"), [a, e]);
  ok(
    await c.rpc("set_guest_rsvp_state", {
      _guest_id: e.guestId,
      _status: "partially_confirmed",
      _confirmed_count: 1,
    }),
  );
  ok(await c.rpc("set_guest_rsvp_state", { _guest_id: b.guestId, _status: "awaiting_response" }));
  // Two recipients remain, but replacing an approved ID is never allowed.
  await assert.rejects(confirm(strict, policyFor(consentEvidence([a, b]))));
  assert.equal(remaining(capacityId), people.length);
  await quote(strict.scope, [a, b]);
  await quote(await save("unanswered"), [a, b, e]);
  // b has not replied either, but was left out of the manual selection.
  const subset = { manualGuestIds: [a.guestId, d.guestId, e.guestId] };
  await quote(await save("manual_awaiting_only", subset), [a]);
  await quote(await save("manual_unanswered", subset), [a, e]);
  await assert.rejects(
    quote(await save("manual_awaiting_only", { manualGuestIds: [d.guestId, e.guestId] }), []),
    /Campaign storage failed: read_campaign_draft_inputs/,
  );
  const manual = await quote(await save("manual", { manualGuestIds: [d.guestId, b.guestId] }), [
    b,
    d,
  ]);
  const scope = await save("all");
  await assert.rejects(confirm(manual, verify));
  const open = await quote(scope, people);
  await assert.rejects(confirm(open, policyFor([])));
  await assert.rejects(
    confirm(open, policyFor(consentEvidence(people), { templateAllowed: false })),
  );
  await assert.rejects(
    confirm(open, policyFor(consentEvidence(people), { senderReady: false })),
    /campaign_sender_unavailable/,
  );
  await assert.rejects(
    confirm(
      open,
      policyFor(consentEvidence(people), { senderId: randomUUID(), senderReady: false }),
    ),
    /Campaign eligibility verification failed/,
  );
  await assert.rejects(confirm(open, policyFor(consentEvidence(people), { canSend: false })));
  await assert.rejects(
    createCampaignStore(service, "https://other.example.test").confirmDraft(
      scope,
      open.approval,
      verify,
    ),
  );
  await assert.rejects(quote(scope, people, { totalMinor: -1 }));
  const foreign = await account();
  await assert.rejects(quote(scope, people, { capacityId: capacity(foreign.eid, people.length) }));
  const changed = await quote(scope, people);
  const [renamed] = ok(
    await c.rpc("update_workspace_guest_details", {
      _guest_id: d.guestId,
      _phone: d.phone,
      _side: "משותף",
      _full_name: "משפחה אחרת",
      _group_size: 3,
    }),
  );
  await assert.rejects(confirm(changed, verify), "group identity changed before approval");
  // Public links issued under the next approval show the updated invitation group.
  assert.equal(renamed.id, d.guestId);
  assert.equal(renamed.full_name, "משפחה אחרת");
  assert.equal(renamed.group_size, 3);
  d.fullName = renamed.full_name;
  assert.equal(remaining(capacityId), people.length);
  assert.equal(
    sql("select count(*) from private.rsvp_campaign_runs where event_id='" + eid + "'"),
    "0",
  );
  console.log(
    "PASS all saved campaign filters, identity, stale version, capacity, origin and policy checks",
  );
  // Exercise expiry through the real service account, without granting UPDATE.
  const aging = await quote(scope, people, { expiresAtMs: Date.now() + 1600 });
  await wait(Math.max(0, aging.reviewed.expiresAtMs - Date.now() + 20));
  await assert.rejects(confirm(aging, verify));
  assert.equal(await store.expire(50), 0);
  assert.equal(
    sql(
      "select count(*) from private.rsvp_campaign_offers where quote_id='" +
        aging.reviewed.quoteId +
        "'",
    ),
    "0",
  );
  assert.equal(remaining(capacityId), people.length);
  const planned = sql(
    "select to_char((clock_timestamp()+interval '70 seconds') at time zone 'Asia/Jerusalem','YYYY-MM-DD\"T\"HH24:MI')",
  );
  const future = await quote(await save("all", { plannedSendLocal: planned }), people);
  assert.equal(future.reviewed.scheduledAtMs, plannedCampaignInstant(planned));
  assert.ok(future.reviewed.scheduledAtMs > Date.now());
  assert.equal(await store.draftStatus(future.scope, future.approval.quoteId), null);
  const booked = await confirm(future, verify);
  await assert.rejects(quote(future.scope, people), /campaign_draft_reserved/);
  assert.equal((await store.draftStatus(future.scope, future.approval.quoteId)).claimed, false);
  const id = booked.queue.campaignId;
  assert.equal(booked.messages.length, 0);
  assert.equal(linkCount(id), 0);
  assert.equal(remaining(capacityId), 0);
  assert.ok(!(await store.pending()).some((row) => row.campaignId === id));
  const [extra] = await audience(owner, 1, { deferLinks: true, offset: 8 });
  // Start before the scheduled minute. No cursor, approval or audience is passed to the worker.
  const messages = [];
  const scheduledAt = future.reviewed.scheduledAtMs;
  const signal = AbortSignal.timeout(Math.max(1, scheduledAt - Date.now() + 15000));
  let sawIdle = false;
  for await (const report of runCampaignScheduler({
    store,
    eligibility: verify,
    signal,
    batchSize: 5,
    pollIntervalMs: 1000,
    transport: {
      concurrency: 2,
      timeoutMs: 4000,
      async submit({ phone, body, senderId: actualSender }) {
        const providerMessageId = "wamid." + randomUUID();
        messages.push({ phone, body, actualSender, providerMessageId, at: Date.now() });
        return { kind: "accepted", providerMessageId };
      },
    },
  })) {
    assert.ok(!report.expiryFailed && !report.discoveryFailed && !report.batchErrors);
    if (!report.inspected) {
      sawIdle = true;
      continue;
    }
    assert.equal(report.accepted, people.length);
    break;
  }
  assert.ok(sawIdle);
  assert.equal(messages.length, people.length);
  const messageFor = (person) => messages.find((m) => m.phone === person.consentedPhone);
  assert.ok(!messageFor(extra), "A guest added after approval must not receive an invitation");
  for (const person of people) {
    const message = messageFor(person);
    assert.ok(message.at >= scheduledAt && message.actualSender === senderId);
    assert.ok(message.body.startsWith("שלום " + person.firstName + " " + origin + "/rsvp/"));
    await verifyPublicLink(message.body.split("/").at(-1), person);
    originalLinks.set(person.guestId, message.body.split(" ").at(-1));
  }
  assert.ok(!(await store.pending()).some((row) => row.campaignId === id));
  assert.equal(linkCount(id), people.length);
  const status = await store.draftStatus(future.scope, future.approval.quoteId);
  assert.equal(status.claimed, true);
  assert.equal(status.counts.queued, people.length);
  assert.equal(status.counts.delivered, 0);
  console.log(
    "PASS automatic dispatch at Israeli wall time, personal links and frozen audience after approval",
  );

  // New drafts must account for prior campaigns even when no manual contact was recorded.
  // The extra group had a reservation but was never handed to a worker.
  const extraBatch = await scenario(owner, [extra]);
  version = extraBatch.quote.draftVersion;
  const cancelled = await reserve(owner, extraBatch);
  assert.equal(await store.cancel(eid, cancelled.campaignId), true);
  const terms = { capacityId: capacity(eid, people.length + 1) };
  // d has no manual contact mark, but the first campaign has already claimed it.
  await quote(
    await save("manual_not_sent", { manualGuestIds: [d.guestId, extra.guestId] }),
    [extra],
    terms,
  );
  const unsent = await save("not_sent");
  const before = await quote(unsent, [extra], terms);
  // Both a and e fail. Only a also has a manual contact mark. Group d was sent.
  assert.equal(
    await signedStatusCallback(
      store,
      senderId,
    )([
      [messageFor(a).providerMessageId, "failed"],
      [messageFor(e).providerMessageId, "failed"],
      [messageFor(d).providerMessageId, "sent"],
    ]),
    200,
  );
  await assert.rejects(
    confirm(before, policyFor(consentEvidence([extra]))),
    /Campaign storage failed: read_campaign_draft_inputs/,
  );
  const fresh = await quote(unsent, [e, extra], terms);
  const eligible = [e, extra];
  const consented = policyFor(consentEvidence(eligible));
  // A definitive failure is eligible but never grants permission to rotate its link.
  await assert.rejects(confirm(fresh, consented), /Campaign eligibility verification failed/);
  assert.equal(remaining(terms.capacityId), people.length + 1);
  const priorMessage = messageFor(e);
  const firstInvitations = await confirm(fresh, { ...consented, ...source });
  for (const { guestId, body } of firstInvitations.messages)
    originalLinks.set(guestId, body.split(" ").at(-1));
  assert.deepEqual(
    firstInvitations.messages.map((m) => m.guestId).sort(),
    eligible.map((p) => p.guestId).sort(),
  );
  assert.ok(
    firstInvitations.messages.find((m) => m.guestId === e.guestId).body === priorMessage.body,
  );
  assert.equal(remaining(terms.capacityId), people.length - 1);
  await assert.rejects(
    quote(unsent, [], terms),
    /Campaign storage failed: read_campaign_draft_inputs/,
  );
  const everyone = await save("all");
  // Only three slots remain after approval. Pricing all five requires separate capacity.
  await assert.rejects(
    quote(everyone, [...people, extra], terms),
    /Campaign storage failed: save_campaign_offer/,
  );
  const allCapacity = capacity(eid, people.length + 1);
  await quote(everyone, [...people, extra], { capacityId: allCapacity });
  assert.equal(remaining(allCapacity), people.length + 1);
  assert.equal(remaining(terms.capacityId), people.length - 1);
  console.log(
    "PASS not_sent excludes prior campaigns and manual contacts, rechecks changed quotes, allows cancelled or failed groups and preserves all",
  );
}
async function checkFirstInvitationAfterPublicReply() {
  const owner = await account();
  const { c, eid, actor } = owner;
  const people = await audience(owner, 3);
  const [respondent, opened, manual] = people;
  const previous = () => store.previousInvitations({ eventId: eid, actorId: actor });
  // An open may be a link preview. A host recording a reply by hand also
  // provides no evidence that the guest actually used their personal link.
  await verifyPublicLink(opened.rsvpLink.url.split("/").at(-1), opened);
  ok(await c.rpc("set_guest_rsvp_state", { _guest_id: manual.guestId, _status: "declined" }));
  assert.deepEqual(await previous(), []);
  const batch = await scenario(owner, people, "central", "not_sent");
  const pending = await reserve(owner, batch);
  assert.equal(await historyBlock(owner, pending), null);

  // Respond without a contact mark or a prior provider handoff. The link
  // itself has not changed, so only the new public response blocks dispatch.
  const { data, error } = await anon.rpc("submit_public_rsvp", {
    _token: respondent.rsvpLink.url.split("/").at(-1),
    _confirmed_count: 0,
  });
  assert.ok(!error && data?.[0]?.status === "declined", "Synthetic public decline failed");
  assert.deepEqual(await previous(), [respondent.guestId]);
  await rejected(plan(owner, pending.capacityId, batch));
  assert.equal(await historyBlock(owner, pending), "recipients");
  assert.deepEqual(await groupsNeedingReview(owner, pending), [respondent.guestId]);
  assert.equal(await store.cancel(eid, pending.campaignId), true);
  assert.equal(remaining(pending.capacityId), people.length);

  // The newly active link has never been used. History must survive rotation.
  const replacement = await issue(c, respondent.guestId);
  assert.ok(replacement.url !== respondent.rsvpLink.url);
  assert.deepEqual(await previous(), [respondent.guestId]);
  const viewer = await account();
  const replies = () => viewer.c.rpc("list_workspace_rsvp_link_reply_ids", { _event_id: eid });
  assert.equal((await replies()).error?.code, "42501");
  const membership = ok(
    await service
      .from("event_members")
      .insert({ event_id: eid, user_id: viewer.actor, role: "viewer" })
      .select("id")
      .single(),
  );
  try {
    assert.deepEqual(ok(await replies()), [respondent.guestId]);
  } finally {
    ok(await service.from("event_members").delete().eq("id", membership.id).select("id").single());
  }
  assert.equal((await replies()).error?.code, "42501");
  async function selected(kind, selection) {
    const { quote } = await scenario(owner, selection, "central", kind);
    const inputs = ok(
      await service.rpc("read_campaign_draft_inputs", {
        _event_id: eid,
        _actor_id: actor,
        _draft_version: quote.draftVersion,
      }),
    );
    return inputs.recipients.map((person) => person.guestId).sort();
  }
  assert.deepEqual(await selected("not_sent", people), [opened.guestId, manual.guestId].sort());
  assert.deepEqual(await selected("manual_not_sent", [respondent, opened]), [opened.guestId]);
  assert.deepEqual(await selected("all", people), people.map((person) => person.guestId).sort());
  console.log(
    "PASS public reply blocks approved first invitations and survives rotation, opens and host edits stay distinct",
  );
}
async function checkPartialReplyAfterApproval() {
  const owner = await account();
  const people = await audience(owner, 2, { deferLinks: true, groupSize: 2 });
  const mark = async (status) =>
    ok(
      await owner.c.rpc("set_guest_rsvp_state", {
        _guest_id: people[1].guestId,
        _status: status,
        _confirmed_count: status === "partially_confirmed" ? 1 : null,
      }),
    );
  const verify = policyFor(consentEvidence(people));
  for (const when of ["before restart", "during verification"]) {
    await mark("awaiting_response");
    const scheduled = await reserve(
      owner,
      await scenario(owner, people, "central", "awaiting_only"),
    );
    assert.equal(await historyBlock(owner, scheduled), null);
    if (when === "before restart") {
      await mark("partially_confirmed");
      await assert.rejects(restart(scheduled, verify));
    } else {
      let observed = false;
      await rejected(
        restart(scheduled, {
          async verify(request) {
            observed = true;
            await mark("partially_confirmed");
            return verify.verify(request);
          },
        }),
      );
      assert.equal(observed, true);
    }
    assert.equal(
      await historyBlock(owner, scheduled),
      "recipients",
      "a partial reply has blocked the original selection",
    );
    assert.deepEqual(await groupsNeedingReview(owner, scheduled), [people[1].guestId]);
    assert.equal(linkCount(scheduled.campaignId), 0);
    assert.equal(
      (await store.load(owner.eid, scheduled.campaignId)).jobs.some((job) => job.claimed),
      false,
    );
    await mark("awaiting_response");
    assert.equal(
      await historyBlock(owner, scheduled),
      null,
      "current eligibility must be re-evaluated",
    );
    assert.deepEqual(await groupsNeedingReview(owner, scheduled), []);
    await mark("partially_confirmed");
    assert.equal(await store.cancel(owner.eid, scheduled.campaignId), true);
    assert.equal(await historyBlock(owner, scheduled), null);
    assert.deepEqual(await groupsNeedingReview(owner, scheduled), []);
  }
  const legacy = await reserve(owner, await scenario(owner, people, "central", "unanswered"));
  const result = await restart(legacy, verify);
  assert.equal(result.messages.length, people.length);
  assert.equal(linkCount(legacy.campaignId), people.length);
  console.log(
    "PASS partial reply before restart and during approval checks blocks strict batches without links, legacy includes partial",
  );
}
async function checkMissingGroup() {
  const owner = await account();
  const people = await audience(owner, 3, { deferLinks: true });
  const pending = await reserve(owner, await scenario(owner, people));
  sql(`delete from public.guests where event_id='${owner.eid}' and id='${people[0].guestId}'`);
  assert.equal(await historyBlock(owner, pending), "recipients");
  assert.deepEqual(await groupsNeedingReview(owner, pending), [null]);
  assert.equal(linkCount(pending.campaignId), 0);
  assert.equal(remaining(pending.capacityId), 0);
  sql(`update public.subscriptions set trial_started_at=now()-interval '30 days',
    trial_expires_at=now()-interval '1 day' where event_id='${owner.eid}'`);
  assert.equal(await historyBlock(owner, pending), "access");
  assert.deepEqual(await groupsNeedingReview(owner, pending), []);
  assert.equal(await store.cancel(owner.eid, pending.campaignId), true);
  assert.equal(remaining(pending.capacityId), people.length);
  console.log("PASS scheduled group removal remains anonymous and review stops on loss of access");
}

async function checkManualReminderChanges() {
  const owner = await account();
  const [outside, ...chosen] = await audience(owner, 4, { deferLinks: true, groupSize: 2 });
  const batch = await scenario(owner, chosen, "central", "manual_awaiting_only");
  const pending = await reserve(owner, batch);
  const policy = policyFor(consentEvidence(chosen));
  const reply = async (person, status) =>
    ok(
      await owner.c.rpc("set_guest_rsvp_state", {
        _guest_id: person.guestId,
        _status: status,
        _confirmed_count: status === "partially_confirmed" ? 1 : null,
      }),
    );

  // Changing a selected group's reply between approval and claim must not
  // replace that group with an unselected one, even at the same audience size.
  await rejected(
    restart(pending, {
      async verify(request) {
        await reply(chosen[0], "partially_confirmed");
        return policy.verify(request);
      },
    }),
  );
  assert.equal(await historyBlock(owner, pending), "recipients");
  assert.equal(linkCount(pending.campaignId), 0);
  await reply(chosen[0], "awaiting_response");
  assert.equal(await historyBlock(owner, pending), null);

  // Dispatch serially so both replies land after the claim but before the
  // second and third handoffs. The worker must check each one independently.
  const submitted = [];
  const dispatcher = createCampaignDispatcher(store, {
    concurrency: 1,
    timeoutMs: 4000,
    async submit({ phone }) {
      submitted.push(phone);
      if (submitted.length === 1) {
        const [partial, confirmed] = chosen.filter((row) => row.phone !== phone);
        await reply(partial, "partially_confirmed");
        await reply(confirmed, "confirmed");
      }
      return { kind: "accepted", providerMessageId: "wamid." + randomUUID() };
    },
  });
  assert.deepEqual(await dispatcher.resumePending(pending, policy, Date.now()), {
    accepted: 1,
    rejected: 2,
    unresolved: 0,
  });
  assert.equal(submitted.length, 1);
  assert.notEqual(submitted[0], outside.phone);
  assert.deepEqual(
    new Set((await store.load(owner.eid, pending.campaignId)).jobs.map((job) => job.guestId)),
    new Set(chosen.map((row) => row.guestId)),
  );
  console.log("PASS selected reminders retain the response filter through claim and dispatch");
}
async function checkWhatsAppResponses() {
  const owner = await account();
  const people = await audience(owner, 5, { deferLinks: true });
  const batch = await scenario(owner, people, "couple");
  const pending = await reserve(owner, batch);
  const policy = policyFor(consentEvidence(people));
  const { senderId, senderSource, quoteId, campaignId } = batch.quote;
  const route = { accountId: "250", phoneNumberId: "251" };
  const calls = [];
  let approved = false;
  let connected = false;
  let credentialReads = 0;
  const id = "wamid." + randomUUID();
  const transport = createWhatsAppTemplateTransport({
    concurrency: 2,
    timeoutMs: 4000,
    graphVersion: "v23.0",
    resolve: () => ({
      ...route,
      senderId,
      senderSource,
      quoteId,
      sourceTemplate: template,
      status: approved ? "APPROVED" : "PAUSED",
      name: "invitation",
      language: "he",
      body: "שלום {{1}} {{2}}",
    }),
    resolveRegistration: () => {
      if (!connected) return null;
      return {
        ...route,
        senderId,
        senderSource,
        readAccessToken() {
          credentialReads++;
          return "fake-couple-token";
        },
      };
    },
    async send(request) {
      assert.equal(request.url, "https://graph.facebook.com/v23.0/251/messages");
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.get("authorization"), "Bearer fake-couple-token");
      const payload = await request.json();
      const index = people.findIndex((person) => person.phone.slice(1) === payload.to);
      calls.push(index);
      switch (index) {
        case 0:
          return Response.json({
            messaging_product: "whatsapp",
            messages: [{ id, message_status: "held_for_quality_assessment" }],
          });
        case 1:
          return Response.json({ error: { code: 132001 } }, { status: 400 });
        case 2:
          throw Error("Simulated loss after submission");
        case 3:
          return Response.json({
            messages: [{ id: "wamid." + randomUUID() }],
            contacts: [{ input: people[0].phone.slice(1) }],
          });
        default:
          return new Response("{");
      }
    },
  });
  const dispatcher = createCampaignDispatcher(store, transport);
  const run = () => dispatcher.resumePending(pending, policy, Date.now());
  // The registry changed after scheduling, even though the consent service
  // still grants eligibility. The original reservation must stay recoverable.
  await assert.rejects(run(), /campaign_template_unavailable/);
  assert.equal(credentialReads, 0);
  assert.equal(calls.length, 0);
  assert.equal(linkCount(campaignId), 0);
  assert.equal(remaining(pending.capacityId), 0);
  const waiting = await store.load(owner.eid, campaignId);
  assert.equal(waiting.jobs.length, people.length);
  assert.ok(waiting.jobs.every((job) => !job.claimed && job.status === "queued"));
  approved = true;
  await assert.rejects(run(), /campaign_sender_unavailable/);
  assert.equal(credentialReads, 0);
  assert.equal(calls.length, 0);
  assert.equal(linkCount(campaignId), 0);
  assert.equal(remaining(pending.capacityId), 0);
  assert.deepEqual(await store.load(owner.eid, campaignId), waiting);
  connected = true;
  assert.deepEqual(await run(), { accepted: 1, rejected: 1, unresolved: 3 });
  assert.deepEqual(await run(), { accepted: 0, rejected: 0, unresolved: 0 });
  assert.equal(linkCount(campaignId), people.length);
  assert.equal(credentialReads, people.length);
  console.log(
    "PASS paused template and disconnected number preserve one reservation without issuing links",
  );
  assert.deepEqual(calls.sort(), [0, 1, 2, 3, 4]);
  const jobs = async () => {
    const queue = await store.load(owner.eid, campaignId);
    return people.map(({ guestId }) => queue.jobs.find((row) => row.guestId === guestId));
  };
  const before = await jobs();
  assert.deepEqual(
    before.map((row) => row.status),
    ["queued", "failed", "queued", "queued", "queued"],
  );
  assert.ok(before[0].providerMessageId === id);
  assert.ok(before.slice(2).every((row) => row.claimed && row.providerMessageId === null));
  const callback = signedStatusCallback(store, senderId, route);
  const receipt = [[id, "delivered", people[0].phone.slice(1)]];
  assert.equal(await callback(receipt, false), 401);
  assert.equal((await jobs())[0].status, "queued");
  assert.equal(await callback(receipt), 200);
  assert.equal(await callback(receipt), 200);
  assert.deepEqual(
    (await jobs()).map((row) => row.status),
    ["delivered", "failed", "queued", "queued", "queued"],
  );
  console.log(
    "PASS WhatsApp held response, refusal, three uncertain outcomes, no automatic replay, signed status",
  );
}

async function checkRetryIdentity() {
  const owner = await account();
  const { eid, c } = owner;
  const people = [
    ...(await audience(owner, 5)),
    ...(await audience(owner, 1, { deferLinks: true, offset: 5 })),
  ];
  const [renamed, moved, replaced, revoked, resized, unchanged] = people;
  const { quote, current } = await scenario(owner, people);
  const { campaignId } = quote;
  const cap = capacity(eid, people.length + 1);
  const initial = await plan(owner, cap, { quote, current });
  assert.equal(initial.claims.length, people.length);
  for (const claim of initial.claims)
    assert.ok(await store.recordClaim(eid, campaignId, claim, { kind: "rejected" }));

  // Each retry has a fresh quote and valid current proofs, but still refers
  // to the same recipient revision as the first (definitively failed) attempt.
  const retry = (person) =>
    plan(owner, cap, {
      quote: {
        ...quote,
        quoteId: randomUUID(),
        targets: [
          {
            guestId: person.guestId,
            revision: person.revision,
            attempt: 2,
            issueOnClaim: !person.rsvpLink,
          },
        ],
      },
      current: { ...current, recipients: [person], remainingMessages: 1 },
    });

  renamed.firstName = "שירה";
  moved.phone = moved.consentedPhone = "+972501555321";
  ok(
    await c.rpc("update_workspace_guest_details", {
      _guest_id: moved.guestId,
      _phone: moved.phone,
      _side: "משותף",
    }),
  );
  for (const person of [renamed, moved]) {
    ok(
      await c.rpc("set_workspace_guest_recipient_name", {
        _event_id: eid,
        _guest_id: person.guestId,
        _expected_phone: person.phone,
        _first_name: person.firstName,
      }),
    );
  }
  replaced.rsvpLink = { ...(await issue(c, replaced.guestId)), eventId: eid };
  ok(await c.rpc("revoke_guest_rsvp_link", { _guest_id: revoked.guestId }));
  revoked.rsvpLink = null;
  sql(`update public.guests set group_size = 2 where id = '${resized.guestId}'`);
  const revised = [renamed, moved, replaced, revoked, resized];
  const linksBefore = linkCount(campaignId);
  for (const person of revised) {
    await rejected(retry(person));
    assert.equal(remaining(cap), 1);
  }
  assert.equal((await store.load(eid, campaignId)).jobs.length, people.length);
  // A link issued during the first claim can still be reused if unchanged.
  const original = initial.messages.find((message) => message.guestId === unchanged.guestId);
  unchanged.rsvpLink = {
    eventId: eid,
    issuedForGuestId: unchanged.guestId,
    active: true,
    url: original.parameters.at(-1),
    expiresAtMs: original.linkExpiresAtMs,
  };
  const second = await retry(unchanged);
  assert.equal(second.claims.length, 1);
  assert.equal(second.claims[0].attempt, 2);
  assert.ok(second.messages[0].body === original.body);
  assert.equal(remaining(cap), 0);
  assert.equal(linkCount(campaignId), linksBefore);
  const fresh = await scenario(owner, revised);
  const approved = await plan(owner, capacity(eid, revised.length), fresh);
  assert.equal(approved.claims.length, revised.length);
  for (const person of revised) {
    const message = approved.messages.find((item) => item.guestId === person.guestId);
    assert.ok(message.phone === person.phone && message.parameters[0] === person.firstName);
    await verifyPublicLink(message.parameters.at(-1).split("/").at(-1), person);
  }
  console.log("PASS retry binds original guest, name and link before spending quota");
}

async function checkLateBatchReceipt() {
  const owner = await account();
  const people = await audience(owner, 2, { deferLinks: true });
  const batch = await scenario(owner, people);
  const { senderId, campaignId, quoteId } = batch.quote;
  batch.quote.scheduledAtMs -= 6 * 60_000;
  const pending = await reserve(owner, batch);
  const callback = signedStatusCallback(store, senderId);
  const policy = policyFor(consentEvidence(people));
  const id = "wamid." + randomUUID();
  const receipt = [[id, "delivered"]];
  let calls = 0;
  let early;
  const dispatcher = createCampaignDispatcher(store, {
    concurrency: 1,
    timeoutMs: 4000,
    async submit() {
      calls++;
      if (calls === 1) {
        // The second guest waits behind other calls longer than the grace period.
        sql(`update private.rsvp_campaign_batches set claimed_at = now() - interval '6 minutes'
             where quote_id='${quoteId}'`);
        return { kind: "accepted", providerMessageId: "wamid." + randomUUID() };
      }
      early = await callback(receipt);
      return { kind: "accepted", providerMessageId: id };
    },
  });
  const run = () => dispatcher.resumePending(pending, policy, Date.now());
  assert.deepEqual(await run(), { accepted: 2, rejected: 0, unresolved: 0 });
  assert.equal(early, 503, "A receipt racing the second response must request redelivery");
  const counts = async () => summarizeCampaignQueue(await store.load(owner.eid, campaignId)).counts;
  assert.equal((await counts()).queued, 2);
  assert.equal(await callback(receipt), 200);
  assert.equal(await callback(receipt), 200);
  assert.equal((await counts()).delivered, 1);
  assert.equal((await run()).accepted, 0);
  assert.equal(calls, 2);
  console.log(
    "PASS early receipt for a late recipient is retried without resending the invitation",
  );
}

async function checkStalledStorage() {
  // Two events, two sender sources. Only this first test owns the pending list.
  const slow = await account();
  const ready = await account();
  const waiting = await audience(slow, 1, { deferLinks: true });
  const others = await audience(ready, 2, { deferLinks: true, offset: 5 });
  const first = await scenario(slow, waiting, "couple");
  first.quote.scheduledAtMs -= 2000;
  const early = await reserve(slow, first);
  const next = await reserve(ready, await scenario(ready, others, "central"));
  const submitted = [];
  const policy = (quoteId) =>
    policyFor(consentEvidence(quoteId === early.quoteId ? waiting : others));
  const eligibility = {
    verify: (request) => policy(request.quoteId).verify(request),
    authorizedPhone: (request) => policy(request.quoteId).authorizedPhone(request),
  };
  const transport = {
    concurrency: 1,
    timeoutMs: 4000,
    async submit({ quoteId, senderSource, attemptKey }) {
      submitted.push({ quoteId, senderSource, attemptKey });
      return { kind: "accepted", providerMessageId: "wamid." + randomUUID() };
    },
  };
  const poll = async (storage) => {
    const worker = runCampaignScheduler({
      store: storage,
      eligibility,
      transport,
      batchSize: 5,
      pollIntervalMs: 1000,
      signal: AbortSignal.timeout(15000),
    });
    try {
      return (await worker.next()).value;
    } finally {
      await worker.return();
    }
  };
  for (const committing of [false, true]) {
    const rpc = committing ? "commit_campaign_batch" : "read_pending_campaign_inputs";
    const held = Promise.withResolvers();
    let intercepted = 0;
    let signal;
    const client = createClient(API_URL, SERVICE_ROLE_KEY, {
      ...options,
      global: {
        async fetch(url, init) {
          const response = await options.global.fetch(url, init);
          if (response.ok && new URL(url).pathname.endsWith("/rpc/" + rpc)) {
            const args = JSON.parse(init.body);
            if ((args._event_id ?? args._quote?.eventId) === slow.eid) {
              intercepted++;
              signal = init.signal;
              // Supabase has already answered. Simulate a late acknowledgement
              // even when the HTTP client is asked to stop waiting.
              await held.promise;
            }
          }
          return response;
        },
      },
    });
    const fallback = setTimeout(held.resolve, 9000);
    try {
      const report = await poll(createCampaignStore(client, origin, 1000));
      assert.equal(intercepted, 1);
      if (committing) assert.ok(!signal);
      else assert.equal(signal?.aborted, true);
      assert.equal(report.inspected, committing ? 1 : 2);
      assert.equal(report.batchErrors, 1);
      assert.equal(report.accepted, committing ? 0 : others.length);
      assert.equal(report.rejected + report.unresolved, 0);
      assert.ok(!report.expiryFailed && !report.discoveryFailed);
      const state = summarizeCampaignQueue(await store.load(slow.eid, early.campaignId));
      assert.deepEqual(state.queuedBreakdown, {
        scheduled: committing ? 0 : 1,
        unconfirmed: committing ? 1 : 0,
        accepted: 0,
      });
      assert.equal(linkCount(early.campaignId), committing ? 1 : 0);
      assert.equal(remaining(early.capacityId), 0);
    } finally {
      clearTimeout(fallback);
      held.resolve();
    }
    assert.deepEqual(
      (await store.pending()).map((b) => b.quoteId),
      committing ? [] : [early.quoteId],
    );
    assert.equal(submitted.length, others.length);
    assert.ok(
      submitted.every((item) => item.quoteId === next.quoteId && item.senderSource === "central"),
    );
  }
  // A restarted worker cannot spend again or release any late messages.
  assert.equal((await poll(store)).inspected, 0);
  assert.equal(submitted.length, others.length);
  assert.equal(new Set(submitted.map((s) => s.attemptKey)).size, others.length);
  assert.equal(linkCount(early.campaignId), 1);
  assert.equal(linkCount(next.campaignId), others.length);
  console.log(
    "PASS delayed read and committed claim, independent campaign, restart without replay",
  );
}

async function checkStalledBinding() {
  const owner = await account();
  const people = await audience(owner, 2, { deferLinks: true });
  const batch = await scenario(owner, people, "couple");
  const { senderId, campaignId } = batch.quote;
  const pending = await reserve(owner, batch);
  const policy = policyFor(consentEvidence(people));
  const callback = signedStatusCallback(store, senderId);
  const held = Promise.withResolvers();
  const submissions = new Set();
  const id = "wamid." + randomUUID();
  let writes = 0;
  let calls = 0;
  let committed = false;
  const delayed = createCampaignStore(
    {
      async rpc(name, args) {
        const response = await service.rpc(name, args);
        if (name === "transition_campaign_attempt" && ++writes === 1) {
          // Keep the real commit visible to webhooks, but withhold the PostgREST response.
          committed = response.error === null && response.data === true;
          await held.promise;
        }
        return response;
      },
    },
    origin,
  );
  const dispatcher = createCampaignDispatcher(delayed, {
    concurrency: 1,
    timeoutMs: 1000,
    async submit({ attemptKey }) {
      submissions.add(attemptKey);
      calls++;
      return { kind: "accepted", providerMessageId: calls === 1 ? id : "wamid." + randomUUID() };
    },
  });
  const run = () => dispatcher.resumePending(pending, policy, Date.now());
  const fallback = setTimeout(held.resolve, 8000);
  try {
    const report = await run();
    assert.ok(committed);
    assert.deepEqual(report, { accepted: 1, rejected: 0, unresolved: 1 });
    assert.equal(submissions.size, 2);
    assert.equal(await callback([[id, "delivered"]]), 200);
    assert.equal(await callback([[id, "delivered"]]), 200);
    const state = await store.load(owner.eid, campaignId);
    assert.equal(state.jobs.length, 2);
    assert.equal(state.jobs.find((j) => j.providerMessageId === id)?.status, "delivered");
    assert.equal(summarizeCampaignQueue(state).counts.delivered, 1);
  } finally {
    clearTimeout(fallback);
    held.resolve();
  }
  assert.deepEqual(await run(), { accepted: 0, rejected: 0, unresolved: 0 });
  assert.equal(calls, 2);
  assert.equal(writes, 2);
  assert.equal(remaining(pending.capacityId), 0);
  assert.equal(linkCount(campaignId), 2);
  console.log("PASS a stalled binding does not block another invitation, lose delivery or replay");
}

async function checkLateConsent() {
  const owner = await account();
  const people = await audience(owner, 1, { deferLinks: true });
  const pending = await reserve(owner, await scenario(owner, people));
  const policy = policyFor(consentEvidence(people));
  let submissions = 0;
  const transport = {
    concurrency: 1,
    timeoutMs: 4000,
    async submit() {
      submissions++;
      return { kind: "accepted", providerMessageId: "wamid." + randomUUID() };
    },
  };
  const first = createCampaignDispatcher(store, { ...transport, timeoutMs: 25 });
  const late = Promise.withResolvers();
  const fallback = setTimeout(late.resolve, 3000);
  let verification;
  try {
    await assert.rejects(
      first.resumePending(
        pending,
        {
          ...policy,
          verify(request) {
            verification = late.promise.then(() => policy.verify(request));
            return verification;
          },
        },
        Date.now(),
      ),
      /Campaign eligibility verification failed/,
    );
  } finally {
    clearTimeout(fallback);
    late.resolve();
  }
  assert.ok(verification);
  await verification;
  assert.equal((await store.load(owner.eid, pending.campaignId)).jobs[0].claimed, false);
  assert.equal(linkCount(pending.campaignId), 0);
  assert.equal(submissions, 0);
  const retry = createCampaignDispatcher(store, transport);
  assert.equal((await retry.resumePending(pending, policy, Date.now())).accepted, 1);
  assert.equal((await retry.resumePending(pending, policy, Date.now())).accepted, 0);
  assert.equal(linkCount(pending.campaignId), 1);
  assert.equal(submissions, 1);
  console.log("PASS late consent creates no link or handoff, fresh verification delivers once");
}
async function checkLastMinuteChanges() {
  const owner = await account();
  const people = [
    ...(await audience(owner, 3)),
    ...(await audience(owner, 4, { deferLinks: true, offset: 3 })),
  ];
  const pending = await reserve(owner, await scenario(owner, people, "central", "not_sent"));
  const consents = new Map(people.map((row) => [row.guestId, row.consentedPhone]));
  const policy = {
    ...policyFor(consentEvidence(people)),
    resolveLink: async ({ guestId }) =>
      people.find((row) => row.guestId === guestId)?.rsvpLink?.url ?? null,
    authorizedPhone: async ({ guestId }) => consents.get(guestId) ?? null,
  };
  const submitted = [];
  let allowed;
  const dispatcher = createCampaignDispatcher(store, {
    concurrency: 1,
    timeoutMs: 4000,
    async submit({ phone }) {
      const person = people.find((row) => row.phone === phone);
      submitted.push(person.guestId);
      if (submitted.length === 1) {
        const [withdrawn, revoked, contacted, renamed, changed, last] = people.filter(
          (row) => row !== person,
        );
        allowed = [person.guestId, last.guestId];
        consents.delete(withdrawn.guestId);
        ok(await owner.c.rpc("revoke_guest_rsvp_link", { _guest_id: revoked.guestId }));
        ok(await owner.c.rpc("mark_guest_rsvp_contact", { _guest_id: contacted.guestId }));
        ok(
          await owner.c.rpc("set_workspace_guest_recipient_name", {
            _event_id: owner.eid,
            _guest_id: renamed.guestId,
            _expected_phone: renamed.phone,
            _first_name: "חדש",
          }),
        );
        ok(
          await owner.c.rpc("update_workspace_guest_details", {
            _guest_id: changed.guestId,
            _phone: "+12025550188",
            _side: "משותף",
          }),
        );
      }
      return { kind: "accepted", providerMessageId: "wamid." + randomUUID() };
    },
  });
  assert.deepEqual(await dispatcher.resumePending(pending, policy, Date.now()), {
    accepted: 2,
    rejected: 5,
    unresolved: 0,
  });
  assert.deepEqual(submitted, allowed);
  const jobs = (await store.load(owner.eid, pending.campaignId)).jobs;
  assert.equal(jobs.filter((j) => j.status === "failed").length, 5);
  assert.deepEqual(await dispatcher.resumePending(pending, policy, Date.now()), {
    accepted: 0,
    rejected: 0,
    unresolved: 0,
  });
  assert.deepEqual(submitted, allowed);
}
try {
  await checkStalledStorage();
  await checkStalledBinding();
  await checkLateBatchReceipt();
  await checkRetryIdentity();
  await checkLateConsent();
  await checkLastMinuteChanges();
  await checkConcurrentApprovals();
  await checkFirstInvitationAfterPublicReply();
  await checkPartialReplyAfterApproval();
  await checkMissingGroup();
  await checkManualReminderChanges();
  await checkWhatsAppResponses();
  await checkSavedAudience({
    account,
    ok,
    sql,
    capacity,
    remaining,
    service,
    anon,
    store,
    origin,
    policyFor,
    createCampaignStore,
  });
  const owner = await account(),
    other = await account();
  const { eid, c } = owner;
  const people = await audience(owner, 2);
  const [one, two] = people;
  const cap = capacity(eid, 2);
  const foreign = capacity(other.eid, 2);
  const incomplete = await scenario(owner, [one], "central", "all");
  await rejected(plan(owner, cap, incomplete));
  assert.equal(remaining(cap), 2);
  assert.equal(await store.load(eid, incomplete.quote.campaignId), null);
  console.log("PASS partial initial selection cannot reserve an all-groups draft");
  const batch = await scenario(owner, people, "couple");
  const { quote: q, current } = batch;
  const cid = q.campaignId;
  const scoped = { _event_id: eid, _campaign_id: cid };
  for (const external of [anon, c, other.c]) {
    for (const [name, params] of [
      ["read_campaign_queue", scoped],
      ["apply_campaign_delivery_receipts", { _receipts: [] }],
      ["list_campaign_previous_invitations", { _actor_id: owner.actor, _event_id: eid }],
      ["list_campaign_approvals", { _actor_id: owner.actor, _event_id: eid }],
      [
        "list_campaign_delivery_details",
        {
          _actor_id: owner.actor,
          _event_id: eid,
          _draft_version: q.draftVersion,
          _quote_id: q.quoteId,
        },
      ],
      [
        "cancel_campaign_approval",
        {
          _actor_id: owner.actor,
          _event_id: eid,
          _draft_version: q.draftVersion,
          _quote_id: q.quoteId,
        },
      ],
      [
        "find_campaign_approval",
        {
          _actor_id: owner.actor,
          _event_id: eid,
          _draft_version: q.draftVersion,
          _quote_id: q.quoteId,
        },
      ],
      [
        "read_campaign_draft_inputs",
        { _event_id: eid, _actor_id: owner.actor, _draft_version: q.draftVersion },
      ],
      [
        "save_campaign_offer",
        { _event_id: eid, _actor_id: owner.actor, _draft_version: q.draftVersion, _offer: {} },
      ],
      ["read_pending_campaign_inputs", { ...scoped, _quote_id: q.quoteId }],
      [
        "can_submit_campaign_attempt",
        {
          ...scoped,
          _actor_id: owner.actor,
          _quote_id: q.quoteId,
          _guest_id: one.guestId,
          _attempt: 1,
          _revision: one.revision,
        },
      ],
      [
        "commit_campaign_batch",
        { _actor_id: owner.actor, _capacity_id: cap, _quote: q, _claim: true },
      ],
      ["list_pending_campaign_batches", { _limit: 10 }],
      ["expire_campaign_batches", { _limit: 10 }],
      ["cancel_campaign_queue", scoped],
      [
        "transition_campaign_attempt",
        { ...scoped, _guest_id: one.guestId, _attempt: 1, _status: "failed", _provider_id: null },
      ],
    ]) {
      const { error } = await external.rpc(name, params);
      assert.ok(
        error && ["42501", "PGRST202"].includes(error.code),
        name + " denied to non-service role",
      );
    }
  }
  assert.ok((await store.load(eid, cid)) === null);
  assert.equal(
    sql(
      "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='private' and c.relname like 'rsvp_campaign_%' and c.relkind='r' and c.relrowsecurity and not has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE') and not has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE')",
    ),
    "5",
  );
  // Prove the RPC refuses to reserve work when an adapter omits or alters approval.
  for (const patch of [null, { ...confirmation(q), totalMinor: q.totalMinor + 1 }]) {
    const unconfirmed = createCampaignStore(
      {
        rpc: (name, args) =>
          service.rpc(
            name,
            name === "commit_campaign_batch"
              ? { ...args, _quote: { ...args._quote, confirmation: patch } }
              : args,
          ),
      },
      origin,
    );
    await rejected(unconfirmed.plan(owner.actor, cap, q, confirmation(q), current, Date.now()));
  }
  const staleTemplate = structuredClone(batch);
  staleTemplate.current.template = "שינוי שלא אושר $קישור";
  await rejected(plan(owner, cap, staleTemplate));
  const stalePhone = structuredClone(batch);
  stalePhone.current.recipients[0].consentedPhone = stalePhone.current.recipients[0].phone =
    "+972501000999";
  await rejected(plan(owner, cap, stalePhone));
  const staleName = structuredClone(batch);
  staleName.current.recipients[0].firstName = "יוסי";
  await rejected(plan(owner, cap, staleName));
  await rejected(plan(other, cap, batch));
  await rejected(plan(owner, foreign, batch));
  const switched = structuredClone(batch);
  const [a, b] = switched.current.recipients;
  [a.rsvpLink.url, b.rsvpLink.url] = [b.rsvpLink.url, a.rsvpLink.url];
  await rejected(plan(owner, cap, switched));
  const wrongHost = structuredClone(batch);
  wrongHost.current.recipients[0].rsvpLink.url = two.rsvpLink.url.replace(
    origin,
    "https://other.example.test",
  );
  await assert.rejects(plan(owner, cap, wrongHost), /Invalid campaign RSVP link/);
  const early = structuredClone(batch);
  early.quote.scheduledAtMs = Date.now() + 30000;
  await rejected(plan(owner, cap, early, early.quote.scheduledAtMs));
  const insufficient = capacity(eid, 1);
  await rejected(plan(owner, insufficient, batch));
  assert.equal(remaining(insufficient), 1);
  assert.equal(remaining(cap), 2);
  assert.equal(remaining(foreign), 2);
  assert.ok((await store.load(eid, cid)) === null);
  console.log(
    "PASS scoped roles, sender authorization, link ownership, database clock and rollback",
  );
  // A public RSVP may already hold a link while acquiring its guest. Never block
  // that request or persist a smaller batch when one row is busy.
  const lock = spawn(
    "docker",
    [
      "exec",
      "-i",
      db,
      "psql",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    { windowsHide: true },
  );
  const closed = once(lock, "close");
  try {
    const ready = once(lock.stdout, "data", { signal: AbortSignal.timeout(6000) });
    lock.stdin.write(
      "begin; set local idle_in_transaction_session_timeout='8s'; select 1 from public.guest_rsvp_links where guest_id='" +
        two.guestId +
        "' for update;\n",
    );
    assert.equal((await ready)[0].toString().trim(), "1");
    await rejected(plan(owner, cap, batch));
    assert.ok((await store.load(eid, cid)) === null);
    assert.equal(remaining(cap), 2);
  } finally {
    lock.stdin.end("rollback;\n");
    await closed;
  }
  console.log("PASS busy RSVP link aborts the entire batch");
  // Use a caller clock before the scheduled instant to split reservation and claim deterministically.
  const reservations = await race(5, () => plan(owner, cap, batch, q.scheduledAtMs - 1));
  assert.ok(reservations.every((r) => !r.claims.length));
  assert.equal(remaining(cap), 0);
  assert.equal((await store.pending()).filter((row) => row.quoteId === q.quoteId).length, 1);
  // A second campaign cannot reuse the first approval or debit a new allocation.
  const rival = structuredClone(batch);
  rival.quote.campaignId = rival.current.campaignId = randomUUID();
  rival.quote.quoteId = randomUUID();
  const rivalCap = capacity(eid, people.length);
  await rejected(plan(owner, rivalCap, rival, q.scheduledAtMs - 1));
  assert.equal(await store.load(eid, rival.quote.campaignId), null);
  assert.equal(remaining(rivalCap), people.length);
  assert.ok((await store.load(other.eid, cid)) === null);
  current.remainingMessages = 0;
  const claims = (await race(8, () => plan(owner, cap, batch))).flatMap((r) => r.claims);
  assert.equal(claims.length, 2);
  assert.equal(new Set(claims.map((r) => r.guestId)).size, 2);
  assert.equal((await store.pending()).length, 0);
  const afterRestart = createCampaignStore(
    createClient(API_URL, SERVICE_ROLE_KEY, options),
    origin,
  );
  const saved = await afterRestart.load(eid, cid);
  assert.equal(saved.jobs.length, 2);
  assert.ok(saved.jobs.every((j) => j.claimed));
  assert.ok(!/QA family|דנה|972501000000|\/rsvp\/|Digest|token|hash/i.test(JSON.stringify(saved)));
  assert.equal((await plan(owner, cap, batch)).claims.length, 0);
  console.log(
    "PASS concurrent scheduling, single allocation, eight claimants and reloading attempts",
  );
  const first = claims.find((job) => job.guestId === one.guestId);
  const second = claims.find((job) => job.guestId === two.guestId);
  assert.ok(await store.canSubmit(owner.actor, eid, cid, second));
  assert.equal(await store.submission(eid, cid, second.key, { kind: "timeout" }), false);
  const mine = { eventId: eid, actorId: owner.actor };
  const scopeFor = ({ draftVersion }) => ({ ...mine, draftVersion });
  const details = () => store.deliveryDetails(scopeFor(q), q.quoteId);
  const firstDetail = async () => (await details()).find((row) => row.guestId === one.guestId);
  const checkBreakdown = async (quoteId, expected) => {
    const status = await store.draftStatus(scopeFor(q), quoteId);
    const tracked = (await store.history(mine)).find((row) => row.quoteId === q.quoteId).status;
    assert.deepEqual(status.queuedBreakdown, expected);
    assert.deepEqual(tracked.queuedBreakdown, expected);
    assert.equal(status.claimed, tracked.claimed);
  };
  await checkBreakdown(q.quoteId, { scheduled: 0, unconfirmed: 2, accepted: 0 });
  assert.deepEqual(await firstDetail(), { guestId: one.guestId, state: "unconfirmed", attempt: 1 });
  for (const patch of [
    { eventId: other.eid },
    { actorId: other.actor },
    { draftVersion: q.draftVersion + 1 },
  ]) {
    await assert.rejects(store.deliveryDetails({ ...scopeFor(q), ...patch }, q.quoteId));
  }
  const providerMessageId = "test." + randomUUID();
  const accepted = { kind: "accepted", providerMessageId };
  const callback = signedStatusCallback(store, q.senderId);
  assert.equal(await callback([[providerMessageId, "sent"]]), 503);
  assert.ok(
    (await store.load(eid, cid)).jobs.every(
      (job) => !job.providerMessageId && job.status === "queued",
    ),
  );
  assert.equal(
    (await race(3, () => store.submission(eid, cid, first.key, accepted))).filter(Boolean).length,
    1,
  );
  await checkBreakdown(q.quoteId, { scheduled: 0, unconfirmed: 1, accepted: 1 });
  const receipt = (status, patch = {}) =>
    store.receipt(eid, cid, {
      verified: true,
      senderId: q.senderId,
      providerMessageId,
      status,
      ...patch,
    });
  assert.equal(await receipt("sent", { verified: false }), false);
  assert.equal(await receipt("sent", { senderId: randomUUID() }), false);
  assert.equal(await callback([[providerMessageId, "sent"]]), 200);
  assert.equal(
    (await store.load(eid, cid)).jobs.find((job) => job.key === first.key)?.status,
    "sent",
  );
  assert.equal(await receipt("sent"), false);
  console.log("PASS early callback requests redelivery until binding without sending again");
  // The timeout on the other claimed job stays unresolved. It must not cause
  // retries for unrelated message IDs on this sender indefinitely.
  sql(`update private.rsvp_campaign_batches set claimed_at = now() - interval '1 hour'
        where campaign_id='${cid}';
      update private.rsvp_campaign_attempts set handoff_at = now() - interval '6 minutes'
        where campaign_id='${cid}' and guest_id='${two.guestId}'`);
  // Checking the same claim again must not restart the grace period.
  assert.ok(await store.canSubmit(owner.actor, eid, cid, second));
  assert.equal(
    await callback([
      ["wamid." + randomUUID(), "sent"],
      [providerMessageId, "failed"],
    ]),
    200,
    "An old timeout must not force a retry of the entire webhook",
  );
  assert.equal(
    (await store.load(eid, cid)).jobs.find((job) => job.key === first.key)?.status,
    "failed",
  );
  assert.deepEqual(
    await store.previousInvitations({ eventId: eid, actorId: owner.actor }),
    [two.guestId],
    "An old timeout still has an unknown outcome, unlike a confirmed failure",
  );
  const retryCap = capacity(eid, 1);
  assert.deepEqual(await firstDetail(), { guestId: one.guestId, state: "failed", attempt: 1 });
  const retry = {
    quote: { ...q, quoteId: randomUUID(), targets: [{ ...q.targets[0], attempt: 2 }] },
    current: { ...current, recipients: [one], remainingMessages: 1 },
  };
  await plan(owner, retryCap, retry, retry.quote.scheduledAtMs - 1);
  await checkBreakdown(retry.quote.quoteId, { scheduled: 1, unconfirmed: 1, accepted: 0 });
  assert.deepEqual(await firstDetail(), { guestId: one.guestId, state: "scheduled", attempt: 2 });
  await assert.rejects(store.deliveryDetails(scopeFor(q), retry.quote.quoteId));
  const retried = (await race(4, () => plan(owner, retryCap, retry))).flatMap((r) => r.claims);
  assert.equal(retried.length, 1);
  assert.equal(retried[0].attempt, 2);
  assert.equal(await receipt("read"), false);
  await assert.rejects(store.submission(eid, cid, retried[0].key, accepted), /reused/);
  const freshId = "test." + randomUUID();
  assert.equal(
    await store.submission(eid, cid, retried[0].key, { ...accepted, providerMessageId: freshId }),
    true,
  );
  assert.equal(await callback([[providerMessageId, "read"]]), 200);
  assert.deepEqual(await firstDetail(), { guestId: one.guestId, state: "accepted", attempt: 2 });
  assert.equal(
    (await store.load(eid, cid)).jobs.find((job) => job.providerMessageId === freshId)?.status,
    "queued",
  );
  await Promise.all(
    ["delivered", "read", "sent", "delivered"].map((s) =>
      receipt(s, { providerMessageId: freshId }),
    ),
  );
  assert.equal(await receipt("failed", { providerMessageId: freshId }), false);
  const tracked = await store.history(mine);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].senderSource, "couple");
  assert.equal(tracked[0].quoteId, q.quoteId);
  assert.deepEqual(tracked[0].status, await store.draftStatus(scopeFor(q), q.quoteId));
  assert.equal(tracked[0].status.attempts, 3);
  assert.equal(tracked[0].status.counts.read, 1);
  assert.deepEqual(
    (await details()).sort((a, b) => a.attempt - b.attempt),
    [
      { guestId: two.guestId, state: "unconfirmed", attempt: 1 },
      { guestId: one.guestId, state: "read", attempt: 2 },
    ],
  );
  assert.equal(await store.cancelApproval(scopeFor(q), q.quoteId), false);
  assert.equal((await store.history(mine))[0].status.cancelled, false);
  console.log(
    "PASS approved history aggregates retries once and claimed work cannot be cancelled by the actor",
  );
  assert.equal(await store.cancel(eid, cid), true);
  assert.equal(await store.cancel(eid, cid), false);
  assert.equal(remaining(cap), 0);
  const summary = summarizeCampaignQueue(await store.load(eid, cid));
  assert.deepEqual(summary, {
    recipients: 2,
    attempts: 3,
    counts: { queued: 1, read: 1, failed: 0, cancelled: 0, delivered: 0, sent: 0 },
    queuedBreakdown: { scheduled: 0, unconfirmed: 1, accepted: 0 },
  });
  assert.equal(
    sql(
      "select count(*) from public.guest_rsvps where guest_id in ('" +
        one.guestId +
        "','" +
        two.guestId +
        "')",
    ),
    "0",
  );
  console.log(
    "PASS correlated receipts, timeout, confirmed retry, monotonic progress and RSVP independence",
  );
  const available = capacity(eid, 2);
  const cancelled = await scenario(owner, people);
  await plan(owner, available, cancelled, cancelled.quote.scheduledAtMs - 1);
  const cancelId = cancelled.quote.campaignId;
  const original = scopeFor(cancelled.quote);
  const stop = (scope) => store.cancelApproval(scope, cancelled.quote.quoteId);
  assert.equal(await stop({ ...original, draftVersion: original.draftVersion + 1 }), false);
  assert.equal(await stop({ ...original, eventId: other.eid }), false);
  const someoneElse = { ...original, actorId: other.actor };
  await assert.rejects(store.history(someoneElse));
  await assert.rejects(store.previousInvitations(someoneElse));
  sql(
    `insert into public.event_members(event_id,user_id,role) values ('${eid}','${other.actor}','event_manager')`,
  );
  try {
    assert.deepEqual(await store.history(someoneElse), []);
    await assert.rejects(
      store.deliveryDetails({ ...scopeFor(q), actorId: other.actor }, q.quoteId),
    );
    // Different editor, same event. Prior handoffs are shared, private approvals are not.
    assert.deepEqual(
      (await store.previousInvitations(someoneElse)).sort(),
      [one.guestId, two.guestId].sort(),
    );
    assert.equal(await stop(someoneElse), false);
  } finally {
    sql(`delete from public.event_members where event_id='${eid}' and user_id='${other.actor}'`);
  }
  sql(`update public.profiles set is_active=false where id='${owner.actor}'`);
  try {
    await assert.rejects(store.history(mine));
    await assert.rejects(details());
    await assert.rejects(store.previousInvitations(mine));
    assert.equal(await stop(original), false);
  } finally {
    sql(`update public.profiles set is_active=true where id='${owner.actor}'`);
  }
  assert.equal(remaining(available), 0);
  console.log(
    "PASS campaign history and cancellation scoped by actor, workspace, active profile and version",
  );
  assert.equal((await race(4, () => store.cancel(eid, cancelId))).filter(Boolean).length, 1);
  assert.equal(remaining(available), 2);
  assert.equal((await plan(owner, available, cancelled)).claims.length, 0);
  assert.equal(summarizeCampaignQueue(await store.load(eid, cancelId)).counts.cancelled, 2);
  // A cancelled run that had no claims permits an explicit, fresh approval of this draft.
  const replacement = structuredClone(cancelled);
  replacement.current.campaignId = replacement.quote.campaignId = randomUUID();
  replacement.quote.quoteId = randomUUID();
  await plan(owner, available, replacement, replacement.quote.scheduledAtMs - 1);
  const secondCapacity = capacity(other.eid, 1);
  const another = await scenario(other, await audience(other, 1));
  another.quote.scheduledAtMs = replacement.quote.scheduledAtMs;
  await plan(other, secondCapacity, another, another.quote.scheduledAtMs - 1);
  const page1 = await store.pending(1);
  const page2 = await store.pending(1, page1[0]);
  assert.deepEqual(
    new Set([...page1, ...page2].map((row) => row.quoteId)),
    new Set([replacement.quote.quoteId, another.quote.quoteId]),
  );
  assert.equal((await store.pending(1, page2[0])).length, 0);
  const sameVersion = (await store.history(mine)).filter(
    (row) => row.draftVersion === original.draftVersion,
  );
  assert.deepEqual(
    sameVersion.map((row) => row.status.cancelled),
    [false, true],
  );
  assert.equal(await stop(original), false);
  assert.equal(remaining(available), 0);
  const cancellations = await race(4, () =>
    store.cancelApproval(original, replacement.quote.quoteId),
  );
  assert.equal(cancellations.filter(Boolean).length, 1);
  assert.equal(remaining(available), 2);
  assert.equal((await store.history(mine))[0].status.counts.cancelled, 2);
  console.log(
    "PASS simultaneous cancellations release capacity once and a stale approval cannot cancel its replacement",
  );
  await store.cancel(other.eid, another.quote.campaignId);
  console.log(
    "PASS fresh approval after unclaimed cancellation and paging due work with identical times",
  );
  const stale = await scenario(owner, people);
  await plan(owner, available, stale, stale.quote.scheduledAtMs - 1);
  const updated = await scenario(owner, people);
  await rejected(plan(owner, available, stale));
  assert.equal((await store.history(mine))[0].blockedBy, "draft");
  assert.deepEqual(await groupsNeedingReview(owner, stale.quote), []);
  assert.equal(await store.cancelApproval(scopeFor(stale.quote), stale.quote.quoteId), true);
  assert.equal((await store.history(mine))[0].blockedBy, null);
  await plan(owner, available, updated, updated.quote.scheduledAtMs - 1);
  const newLink = await issue(c, one.guestId);
  await rejected(plan(owner, available, updated));
  one.rsvpLink = { ...newLink, eventId: eid };
  await rejected(plan(owner, available, updated));
  await store.cancel(eid, updated.quote.campaignId);
  const changed = await scenario(owner, people);
  await plan(owner, available, changed, changed.quote.scheduledAtMs - 1);
  sql("update public.guests set full_name='Changed' where id='" + one.guestId + "';");
  await rejected(plan(owner, available, changed));
  await store.cancel(eid, changed.quote.campaignId);
  assert.equal(remaining(available), 2);
  console.log("PASS single cancellation refund, changed draft, replaced link, changed guest");
  const expiring = await scenario(owner, people);
  expiring.quote.expiresAtMs = Date.now() + 1500;
  await plan(owner, available, expiring, expiring.quote.scheduledAtMs - 1);
  await wait(Math.max(0, expiring.quote.expiresAtMs - Date.now() + 50));
  assert.equal((await store.history(mine))[0].blockedBy, "expired");
  assert.equal((await store.pending()).length, 0);
  assert.equal(await store.expire(10), 1);
  assert.equal(await store.expire(10), 0);
  assert.equal(remaining(available), 2);
  const nameChange = await scenario(owner, people);
  await plan(owner, available, nameChange, nameChange.quote.scheduledAtMs - 1);
  ok(
    await c.rpc("set_workspace_guest_recipient_name", {
      _event_id: eid,
      _guest_id: one.guestId,
      _expected_phone: one.phone,
      _first_name: "שירה",
    }),
  );
  await rejected(plan(owner, available, nameChange));
  one.firstName = "שירה";
  assert.deepEqual(await groupsNeedingReview(owner, nameChange.quote), [one.guestId]);
  await rejected(plan(owner, available, nameChange));
  await store.cancel(eid, nameChange.quote.campaignId);
  const targeted = await scenario(owner, people, "central", "unanswered");
  await plan(owner, available, targeted, targeted.quote.scheduledAtMs - 1);
  const response = ok(
    await anon.rpc("submit_public_rsvp", {
      _token: two.rsvpLink.url.split("/").at(-1),
      _confirmed_count: 1,
    }),
  );
  assert.equal(response[0].status, "confirmed");
  await rejected(plan(owner, available, targeted));
  assert.deepEqual(await groupsNeedingReview(owner, targeted.quote), [two.guestId]);
  await store.cancel(eid, targeted.quote.campaignId);
  assert.equal(remaining(available), 2);
  console.log("PASS public reply removes the group from an unanswered-only campaign");
  const disputed = await scenario(owner, people);
  await plan(owner, available, disputed, disputed.quote.scheduledAtMs - 1);
  const [attempt] = await Promise.all([
    plan(owner, available, disputed),
    store.cancel(eid, disputed.quote.campaignId),
  ]);
  const final = await store.load(eid, disputed.quote.campaignId);
  assert.ok(final.cancelled);
  assert.ok(attempt.messages.length === 0 || attempt.messages.length === people.length);
  assert.equal(remaining(available) + attempt.messages.length, people.length);
  assert.equal(final.jobs.filter((j) => j.claimed).length, attempt.messages.length);
  assert.equal(final.jobs.filter((j) => j.status === "cancelled").length, remaining(available));
  console.log("PASS cancellation concurrent with batch dispatch");
  const concurrent = await scenario(owner, people);
  const concurrentCap = capacity(eid, people.length);
  await plan(owner, concurrentCap, concurrent, concurrent.quote.scheduledAtMs - 1);
  const [started, stopped] = await Promise.all([
    plan(owner, concurrentCap, concurrent),
    store.cancelApproval(scopeFor(concurrent.quote), concurrent.quote.quoteId),
  ]);
  const outcome = (await store.history(mine))[0].status;
  assert.equal(outcome.cancelled, stopped);
  assert.equal(outcome.claimed, !stopped);
  assert.equal(started.messages.length, stopped ? 0 : people.length);
  assert.equal(remaining(concurrentCap), stopped ? people.length : 0);
  console.log("PASS actor cancellation and worker claim have mutually exclusive outcomes");
  const large = await audience(other, 100);
  const bulk = await scenario(other, large);
  // An older approval for another workspace is still due, but its draft has changed.
  // Give both the same due time and put the stale quote first across one-row pages.
  const obsolete = await scenario(owner, people);
  obsolete.quote.scheduledAtMs = bulk.quote.scheduledAtMs;
  [obsolete.quote.quoteId, bulk.quote.quoteId] = [
    obsolete.quote.quoteId,
    bulk.quote.quoteId,
  ].sort();
  const blocked = await reserve(owner, obsolete);
  await scenario(owner, people);
  const scheduled = await reserve(other, bulk);
  assert.deepEqual(
    (await store.pending()).map((r) => r.quoteId),
    [blocked.quoteId, scheduled.quoteId],
  );
  const policy = {
    ...policyFor(consentEvidence(large)),
    resolveLink: async ({ eventId, guestId }) =>
      eventId === other.eid ? large.find((r) => r.guestId === guestId)?.rsvpLink.url : null,
  };
  const messages = [];
  let recipientReads = 0,
    transitions = 0;
  const resumeBatch = async () => {
    // Count reads by the worker that actually sends. Competing workers may
    // legitimately reload the winning claim as they lose the commit race.
    let submitting = false;
    const batchStore = createCampaignStore(
      {
        rpc(name, args) {
          if (submitting && name === "read_campaign_queue") recipientReads++;
          if (name === "transition_campaign_attempt") transitions++;
          return service.rpc(name, args);
        },
      },
      origin,
    );
    const transport = {
      concurrency: 8,
      timeoutMs: 4000,
      async submit({ attemptKey: key, senderId, senderSource, quoteId, phone, body }) {
        submitting = true;
        const r = large.find((recipient) => recipient.consentedPhone === phone);
        if (
          !r ||
          senderSource !== "central" ||
          senderId !== bulk.quote.senderId ||
          quoteId !== bulk.quote.quoteId ||
          key !== JSON.stringify([other.eid, bulk.quote.campaignId, r.guestId, 1]) ||
          body !== "שלום " + r.firstName + " " + r.rsvpLink.url
        )
          throw Error("Incorrect synthetic recipient");
        const providerMessageId = "wamid." + randomUUID();
        messages.push({ key, guestId: r.guestId, phone, providerMessageId });
        return { kind: "accepted", providerMessageId };
      },
    };
    const totals = { accepted: 0, rejected: 0, unresolved: 0 };
    const scans = [];
    for await (const report of runCampaignScheduler({
      store: batchStore,
      transport,
      eligibility: policy,
      batchSize: 1,
      pollIntervalMs: 1000,
      signal: AbortSignal.timeout(30000),
    })) {
      assert.ok(!report.discoveryFailed && !report.expiryFailed);
      scans.push(report);
      assert.ok(scans.length <= 3);
      if (!report.inspected) break;
      for (const key of Object.keys(totals)) totals[key] += report[key];
    }
    assert.equal(scans[0].batchErrors, 1);
    assert.equal(scans.at(-1).inspected, 0);
    return totals;
  };
  const reports = await race(3, resumeBatch);
  assert.deepEqual(
    reports.map((r) => r.accepted).sort((a, b) => a - b),
    [0, 0, 100],
  );
  assert.ok(reports.every((r) => r.rejected === 0 && r.unresolved === 0));
  assert.deepEqual(await resumeBatch(), { accepted: 0, rejected: 0, unresolved: 0 });
  assert.equal(recipientReads, 0, "Recording each recipient must not reload the full queue");
  assert.equal(transitions, 100);
  assert.equal(messages.length, 100);
  assert.equal(new Set(messages.map((m) => m.key)).size, 100);
  assert.equal(new Set(messages.map((m) => m.phone)).size, 100);
  assert.equal(remaining(scheduled.capacityId), 0);
  assert.equal((await store.history(mine))[0].blockedBy, "draft");
  assert.ok((await store.load(eid, blocked.campaignId)).jobs.every((job) => !job.claimed));
  assert.ok(await store.cancel(eid, blocked.campaignId));
  assert.equal(remaining(blocked.capacityId), people.length);
  const bound = (await store.load(other.eid, bulk.quote.campaignId)).jobs;
  assert.equal(bound.length, 100);
  for (const job of bound) {
    assert.equal(job.status, "queued");
    assert.equal(job.providerMessageId, messages.find((m) => m.key === job.key)?.providerMessageId);
  }
  console.log(
    "PASS 3 schedulers skip stale first page, 100 personalized handoffs once each, no external calls",
  );
  await checkBulkReceipts(other, bulk.quote, messages, q.senderId);
  await checkDeferredLinks(other);
  await checkWorkerGuards(other);
  await checkCampaignDates();
  await checkRestartedWorker(await account());
  // The database can win the commit while the worker receives no response.
  const lost = await scenario(owner, people);
  const uncertain = capacity(eid, people.length);
  const lossy = createCampaignStore(
    {
      rpc: async (name, params) => {
        const result = await service.rpc(name, params);
        if (name === "commit_campaign_batch" && result.data?.committed === true)
          throw Error("Unobserved commit");
        return result;
      },
    },
    origin,
  );
  await rejected(
    lossy.plan(
      owner.actor,
      uncertain,
      lost.quote,
      confirmation(lost.quote),
      lost.current,
      Date.now(),
    ),
  );
  assert.equal(remaining(uncertain), 0);
  assert.equal((await plan(owner, uncertain, lost)).messages.length, 0);
  assert.ok((await store.load(eid, lost.quote.campaignId)).jobs.every((job) => job.claimed));
  console.log("PASS ambiguous commit cannot release the same messages again");
  const expiredCapacity = capacity(eid, people.length);
  const expiredOwner = await scenario(owner, people);
  await plan(owner, expiredCapacity, expiredOwner, expiredOwner.quote.scheduledAtMs - 1);
  sql(
    "update public.subscriptions set trial_started_at=now()-interval '30 days', trial_expires_at=now()-interval '1 day' where event_id='" +
      eid +
      "';",
  );
  await rejected(plan(owner, expiredCapacity, expiredOwner));
  assert.equal((await store.history(mine))[0].blockedBy, "access");
  assert.equal((await store.history(mine))[0].status.cancelled, false);
  assert.equal(
    await store.cancelApproval(scopeFor(expiredOwner.quote), expiredOwner.quote.quoteId),
    false,
  );
  assert.equal(remaining(expiredCapacity), 0);
  assert.equal(await store.cancel(eid, expiredOwner.quote.campaignId), true);
  assert.equal(remaining(expiredCapacity), 2);
  console.log("PASS expired quote, expired trial and cancellation while read-only");
  const cancelledRows = await store.deliveryDetails(
    scopeFor(expiredOwner.quote),
    expiredOwner.quote.quoteId,
  );
  assert.ok(cancelledRows.length === 2 && cancelledRows.every((row) => row.state === "cancelled"));
  sql(`delete from public.guests where event_id='${eid}' and id='${one.guestId}'`);
  assert.deepEqual(
    (await details()).sort((a, b) => a.attempt - b.attempt),
    [
      { guestId: two.guestId, state: "unconfirmed", attempt: 1 },
      { guestId: null, state: "read", attempt: 2 },
    ],
  );
  console.log(
    "PASS per-group receipts are private to the approver, use the last attempt and hide deleted IDs",
  );
  await checkDraftFiltersAndSchedule();
} finally {
  for (const id of users.reverse()) ok(await service.auth.admin.deleteUser(id));
}
assert.equal(sql("select count(*) from private.rsvp_campaign_offers"), "0");
assert.equal(sql("select count(*) from private.rsvp_campaign_runs"), "0");
assert.equal(sql("select count(*) from private.rsvp_campaign_capacity"), "0");
assert.equal(sql("select count(*) from private.rsvp_campaign_batches"), "0");
assert.equal(sql("select count(*) from private.rsvp_campaign_attempts"), "0");
console.log("PASS local fixture teardown including event cascade");
