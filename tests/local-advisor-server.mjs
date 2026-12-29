// Exercise the shared handler against isolated Auth and PostgREST. No model or paid service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { createAdvisorHandler } from "../supabase/functions/_shared/advisor.ts";
import { validateAdvisorRequest } from "../src/lib/ai-advisor.ts";

const { API_URL, PUBLISHABLE_KEY, app, service, account, cleanupAccounts, checked } =
  localAuthFixture(false);
const config = { allowedOrigin: app, projectUrl: API_URL, publishableKey: PUBLISHABLE_KEY };
const answer = { version: 1, summary: "בדיקת תקציב", recommendations: [] };
const privateMarker = "מידע פרטי לבדיקה";
const sent = [];
const approvals = new Map();
let attempts = 0;
let afterReserve;
let respond;
const handler = createAdvisorHandler({
  ...config,
  integration: {
    async quote() {
      throw Error("Unexpected pricing request");
    },
    async reserve(scope, offer) {
      attempts++;
      if (!isDeepStrictEqual(approvals.get(offer.approvalId), { scope, offer })) return null;
      approvals.delete(offer.approvalId);
      await afterReserve?.();
      return async (facts) => {
        sent.push(facts);
        return respond ? respond() : answer;
      };
    },
  },
});
const disabled = createAdvisorHandler({ ...config, integration: null });
for (const change of [
  { allowedOrigin: "*" },
  { allowedOrigin: "https://*.example.test" },
  { allowedOrigin: "http://example.test" },
  { projectUrl: "https://unknown.invalid" },
  { publishableKey: "sb_secret_invalid" },
])
  assert.throws(() => createAdvisorHandler({ ...config, ...change, integration: null }));

function approve(actor, body) {
  const offer = {
    approvalId: randomUUID(),
    maxMinor: 0,
    currency: "ILS",
    expiresAtMs: Date.now() + 60000,
  };
  approvals.set(
    offer.approvalId,
    structuredClone({ scope: { ...body, actorId: actor.id }, offer }),
  );
  return { ...body, action: "confirm", confirmed: true, offer };
}
async function send(
  actor,
  body,
  { method = "POST", origin = app, content = "application/json", dispatch = handler } = {},
) {
  const token = actor?.client
    ? (await actor.client.auth.getSession()).data.session.access_token
    : actor;
  const response = await dispatch(
    new Request(app + "/advisor", {
      method,
      headers: {
        origin,
        "Content-Type": content,
        ...(token && { Authorization: "Bearer " + token }),
      },
      body: method === "POST" ? JSON.stringify(body) : undefined,
    }),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), app);
  if (response.status !== 204) {
    const json = await response.json();
    assert.ok(
      isDeepStrictEqual(json, response.ok ? answer : { error: "advisor_unavailable" }),
      "Only validated answers and generic errors",
    );
  }
  return response.status;
}
async function run(actor, body) {
  const before = sent.length;
  assert.equal(await send(actor, approve(actor, body)), 200, body.intent.kind);
  assert.equal(sent.length, before + 1);
  const facts = sent.at(-1);
  assert.ok(validateAdvisorRequest(facts));
  assert.deepEqual(facts.intent, body.intent);
  const encoded = JSON.stringify(facts);
  for (const marker of [
    body.eventId,
    actor.email,
    actor.id,
    privateMarker,
    "approvalId",
    "authorization",
    "guest_id",
    "phone",
  ])
    assert.ok(!encoded.includes(marker), "Private field received by adapter");
  return facts;
}

async function seed(owner) {
  const { client } = owner;
  const wedding_date = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const { id: event_id } = checked(
    await client
      .from("events")
      .update({ wedding_date })
      .eq("owner_id", owner.id)
      .select("id")
      .single(),
    "date",
  );
  checked(
    await client
      .from("guest_settings")
      .update({ total_invited: 100, attendance_rate: 80, reserve: 5, avg_envelope_price: 400 })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "settings",
  );
  checked(await client.from("event_budget_plans").insert({ event_id, amount: 35000 }), "plan");
  const { id: vendor_id } = checked(
    await client
      .from("vendors")
      .insert({ event_id, business_name: privateMarker, category: "photo", status: "booked" })
      .select("id")
      .single(),
    "vendor",
  );
  const expenses = checked(
    await client
      .from("expenses")
      .insert([
        {
          event_id,
          name: privateMarker,
          category: "venue",
          price: 0,
          meal_price: 250,
          vendor_id: null,
        },
        {
          event_id,
          name: privateMarker,
          category: "photo",
          price: 9007,
          meal_price: null,
          vendor_id,
        },
      ])
      .select("id,vendor_id"),
    "expenses",
  );
  const [pair] = await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: privateMarker,
    _group_size: 2,
  });
  await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: "קבוצה אחרת",
    _group_size: 3,
  });
  await owner.rpc("set_guest_rsvp_state", {
    _guest_id: pair.id,
    _status: "confirmed",
    _confirmed_count: null,
  });
  const tableId = randomUUID();
  await owner.rpc("save_seating_layout", {
    _event_id: event_id,
    _layout_id: randomUUID(),
    _expected_version: null,
    _name: privateMarker,
    _activate: true,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [],
      tables: [
        {
          id: tableId,
          number: 1,
          name: privateMarker,
          x: 500,
          y: 300,
          shape: "round",
          capacity: 8,
          rotation: 0,
          locked: false,
          notes: privateMarker,
        },
      ],
      assignments: [
        { id: randomUUID(), tableId, guestId: pair.id, memberId: null, count: 2, seatNumber: null },
      ],
    },
  });
  return { eventId: event_id, expenseId: expenses.find((row) => row.vendor_id === vendor_id).id };
}
try {
  const owner = await account();
  const other = await account();
  const { eventId, expenseId } = await seed(owner);
  const topic = (kind) => ({ eventId, intent: { kind }, basis: "manual" });
  const budget = topic("budget_review");
  const payment = topic("payment_risks");
  const health = { eventId, intent: { kind: "planning_gaps" } };
  const impact = { ...topic("guest_count_impact"), fewerInvitations: 10 };
  const sample = approve(owner, budget);
  assert.equal(await send(null, sample, { method: "OPTIONS" }), 204);
  assert.equal(await send(owner, sample, { dispatch: disabled }), 503);
  assert.equal(await send(owner, sample, { method: "GET" }), 405);
  assert.equal(await send(owner, sample, { origin: "https://other.invalid" }), 403);
  assert.equal(await send(owner, sample, { content: "text/plain" }), 415);
  assert.equal(await send(null, sample), 401);
  assert.equal(await send("invalid", sample), 401);
  assert.equal(await send(other, sample), 403);
  assert.equal(await send(owner, approve(owner, payment)), 403);
  for (const change of [
    { offer: { ...sample.offer, approvalId: "bad" } },
    { confirmed: false },
    { action: "quote" },
    { offer: undefined, confirmed: undefined, approvalId: sample.offer.approvalId },
    { eventId: "bad" },
    { actorId: owner.id },
    { role: "admin" },
    { name: privateMarker },
    { question: privateMarker },
    { finance: { committed: 0 } },
    { basis: "unverified" },
    { basis: undefined },
    { intent: { kind: "planning_gaps" } },
    { intent: { kind: "saving_target", targetAmount: 0 } },
    { intent: { kind: "budget_review", note: privateMarker } },
    { fewerInvitations: 10 },
    { intent: impact.intent },
    { intent: impact.intent, fewerInvitations: -1 },
  ])
    assert.equal(await send(owner, { ...sample, ...change }), 400);
  assert.equal(attempts, 0);
  assert.equal(sent.length, 0);
  console.log("PASS transport, authentication, cross-event, strict input, Trial payment denial");

  const duplicate = await Promise.all([send(owner, sample), send(owner, sample)]);
  assert.deepEqual(duplicate.sort(), [200, 409]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].finance, { planned: 35000, committed: 30257, variance: 4743 });
  const pending = approve(owner, budget);
  assert.equal(await send(owner, { ...pending, basis: "list" }), 409);
  assert.equal(await send(owner, { ...pending, intent: { kind: "vendor_review" } }), 409);
  assert.equal(sent.length, 1);
  assert.equal(await send(owner, pending), 200);
  assert.equal((await run(owner, { ...budget, basis: "list" })).finance.committed, 11257);
  assert.deepEqual((await run(owner, topic("vendor_review"))).finance, {
    linkedVendors: 1,
    linkedCommitted: 9007,
    largestCommitment: 9007,
  });
  assert.deepEqual((await run(owner, impact)).scenario, {
    expectedAttendees: 72,
    expectedExpenses: 28257,
    expectedGiftIncome: 28800,
    expectedProfit: 543,
  });
  assert.deepEqual((await run(owner, topic("break_even_gift"))).scenario, {
    breakEvenGift: 378.22,
  });
  assert.deepEqual(
    (await run(owner, { ...budget, intent: { kind: "saving_target", targetAmount: 1000 } }))
      .scenario,
    { expectedExpenses: 30257, expectedProfit: 1743 },
  );
  const ready = (await run(owner, health)).health;
  assert.equal(ready.areaScores.seating, 100);
  assert.equal(ready.areaScores.rsvp, 50);
  assert.equal(ready.areaScores.budget, 100);
  assert.equal(ready.areaScores.payments, null);
  console.log(
    "PASS single-use approval, manual/list pricing, vendor and scenario amounts, active seating and RSVP",
  );

  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", eventId)
      .select("event_id")
      .single(),
    "premium",
  );
  checked(
    await owner.client.from("expense_payments").insert([
      { expense_id: expenseId, amount: 1007, note: privateMarker, payment_date: "2025-01-01" },
      { expense_id: expenseId, amount: 35, note: privateMarker, payment_date: "2099-01-01" },
    ]),
    "payments",
  );
  assert.deepEqual((await run(owner, payment)).finance, {
    committed: 30257,
    paid: 1007,
    remaining: 29250,
    overpaid: 0,
  });
  const bad = approve(owner, budget);
  respond = () => ({ ...answer, summary: "נתון שגוי 123" });
  assert.equal(await send(owner, bad), 502);
  assert.equal(await send(owner, bad), 409);
  respond = () => {
    throw Error(privateMarker);
  };
  assert.equal(await send(owner, approve(owner, budget)), 502);
  respond = null;
  console.log(
    "PASS Premium cash totals, future payment exclusion, unsafe replies, error isolation",
  );

  checked(
    await service
      .from("event_members")
      .insert({ event_id: eventId, user_id: other.id, role: "guest_manager" }),
    "membership",
  );
  async function role(role) {
    checked(
      await service
        .from("event_members")
        .update({ role })
        .eq("event_id", eventId)
        .eq("user_id", other.id)
        .select("id")
        .single(),
      "role",
    );
  }
  assert.equal(await send(other, approve(other, budget)), 403);
  await role("viewer");
  assert.equal(await send(other, approve(owner, budget)), 409);
  assert.equal((await run(other, budget)).finance.committed, 30257);
  const before = sent.length;
  afterReserve = () => role("guest_manager");
  assert.equal(await send(other, approve(other, budget)), 403);
  assert.equal(sent.length, before);
  afterReserve = null;
  await role("viewer");
  respond = async () => {
    await role("guest_manager");
    return answer;
  };
  assert.equal(await send(other, approve(other, budget)), 403);
  assert.equal(sent.length, before + 1);
  respond = null;
  checked(
    await service
      .from("profiles")
      .update({ is_active: false })
      .eq("id", owner.id)
      .select("id")
      .single(),
    "suspend",
  );
  assert.equal(await send(owner, approve(owner, budget)), 403);
  assert.equal(sent.length, before + 1);
  console.log(
    "PASS role, approval owner, revocation during dispatch and response, suspended profile",
  );
} finally {
  await cleanupAccounts();
}
