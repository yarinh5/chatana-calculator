// Requires the pending advisor SQL in the isolated wedding-os-qa stack.
// Both price and provider are synthetic. Only local Auth and PostgREST see traffic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { validateAdvisorRequest } from "../src/lib/ai-advisor.ts";
import { createAdvisorApprovals } from "../supabase/functions/_shared/advisor-approvals.ts";
import { createAdvisorHandler } from "../supabase/functions/_shared/advisor.ts";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, PUBLISHABLE_KEY, app, service, account, checked, cleanupAccounts } =
  localAuthFixture(false);
const answer = { version: 1, summary: "בדיקת תקציב", recommendations: [] };
const sent = [];
const bound = [];
const provider = async (...args) => {
  sent.push(args);
  return answer;
};

function server({ store = service, quote, bind = async () => provider } = {}) {
  return createAdvisorHandler({
    projectUrl: API_URL,
    publishableKey: PUBLISHABLE_KEY,
    allowedOrigin: app,
    integration: createAdvisorApprovals(store, {
      quote:
        quote ??
        (async () => {
          throw Error("Unexpected quote");
        }),
      async bind(scope, offer) {
        bound.push(structuredClone({ scope, offer }));
        return bind(scope, offer);
      },
    }),
  });
}

async function post(handler, actor, body, expected = answer) {
  const token = (await actor.client.auth.getSession()).data.session.access_token;
  const response = await handler(
    new Request(app + "/advisor", {
      method: "POST",
      headers: {
        origin: app,
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    }),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(
    isDeepStrictEqual(
      await response.json(),
      response.ok ? expected : { error: "advisor_unavailable" },
    ),
    "Unexpected response fields",
  );
  return response.status;
}

async function requestOffer(actor, question, { ttl = 60000, store = service } = {}) {
  const offer = {
    approvalId: randomUUID(),
    maxMinor: 7,
    currency: "ILS",
    expiresAtMs: Date.now() + ttl,
  };
  let quoted;
  const handler = server({
    store,
    quote: async (scope) => {
      quoted = structuredClone(scope);
      return offer;
    },
  });
  assert.equal(await post(handler, actor, { ...question, action: "quote" }, offer), 200);
  assert.ok(
    isDeepStrictEqual(quoted, { ...question, actorId: actor.id }),
    "Unverified quote scope",
  );
  return { ...question, action: "confirm", confirmed: true, offer };
}

async function seed(actor) {
  const [{ event_id }] = await actor.rpc("list_my_workspace_access");
  checked(
    await actor.client
      .from("guest_settings")
      .update({ total_invited: 80, attendance_rate: 80, reserve: 5, avg_envelope_price: 400 })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "guest settings",
  );
  checked(
    await actor.client
      .from("expenses")
      .insert({ event_id, name: "ספק בדיקה", category: "photo", price: 5000, meal_price: null }),
    "expense",
  );
  return event_id;
}

try {
  const owner = await account();
  const viewer = await account();
  const eventId = await seed(owner);
  const otherEventId = await seed(viewer);
  checked(
    await service
      .from("event_members")
      .insert({ event_id: eventId, user_id: viewer.id, role: "viewer" }),
    "share",
  );
  const budget = { eventId, intent: { kind: "budget_review" }, basis: "manual" };
  const saving = { ...budget, intent: { kind: "saving_target", targetAmount: 100 } };
  const action = server();
  const rpcArgs = new Map();
  const capture = {
    rpc(name, args) {
      rpcArgs.set(name, structuredClone(args));
      return service.rpc(name, args);
    },
  };
  const pending = await requestOffer(viewer, saving, { store: capture });
  const { offer } = pending;
  for (const change of [
    { confirmed: false },
    { confirmed: undefined },
    { actorId: viewer.id },
    { offer: { ...offer, maxMinor: 0.5 } },
    { offer: { ...offer, expiresAtMs: "later" } },
    { offer: { ...offer, secret: true } },
  ])
    assert.equal(await post(action, viewer, { ...pending, ...change }), 400);

  // Both users can view this budget, and the same approver can view both events.
  assert.equal(await post(action, owner, pending), 409);
  for (const change of [
    { eventId: otherEventId },
    { intent: budget.intent },
    { intent: { ...saving.intent, targetAmount: 200 } },
    { offer: { ...offer, approvalId: randomUUID() } },
    { offer: { ...offer, maxMinor: offer.maxMinor + 1 } },
    { offer: { ...offer, maxMinor: 0 } },
    { offer: { ...offer, expiresAtMs: offer.expiresAtMs + 1 } },
    { offer: { ...offer, currency: "USD" } },
  ])
    assert.equal(await post(action, viewer, { ...pending, ...change }), 409);
  const impact = { ...budget, intent: { kind: "guest_count_impact" }, fewerInvitations: 3 };
  const reduction = await requestOffer(owner, impact);
  assert.equal(await post(action, owner, { ...reduction, fewerInvitations: 2 }), 409);
  assert.equal(await post(action, owner, { ...reduction, basis: "list" }), 409);
  assert.equal(bound.length, 0);
  assert.equal(sent.length, 0);
  console.log(
    "PASS explicit consent and exact actor, workspace, topic, assumptions and offer binding",
  );

  // Each handler gets its own approval adapter. Their only coordination is in Postgres.
  const results = await Promise.all(
    Array.from({ length: 4 }, () => post(server({ store: capture }), viewer, pending)),
  );
  assert.deepEqual(results.sort(), [200, 409, 409, 409]);
  assert.equal(await post(server(), viewer, pending), 409);
  assert.ok(
    isDeepStrictEqual(bound, [{ scope: { ...saving, actorId: viewer.id }, offer }]),
    "Incorrect provider binding",
  );
  assert.equal(sent.length, 1);
  const [facts] = sent[0];
  assert.equal(sent[0].length, 1);
  assert.ok(validateAdvisorRequest(facts));
  assert.deepEqual(facts.intent, saving.intent);
  for (const field of [
    viewer.id,
    viewer.email,
    eventId,
    offer.approvalId,
    "maxMinor",
    "currency",
    "expiresAtMs",
    "ספק בדיקה",
  ])
    assert.ok(
      !JSON.stringify(facts).includes(field),
      "Identifying or billing details reached provider",
    );

  const anon = createClient(API_URL, PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
  });
  for (const name of ["record_advisor_offer", "consume_advisor_offer"]) {
    assert.ok(rpcArgs.has(name), "Expected service operation");
    // Even the trusted pricing service cannot recreate or claim the same spent ID.
    assert.equal(checked(await service.rpc(name, rpcArgs.get(name)), "spent offer replay"), false);
    for (const client of [anon, viewer.client]) {
      const { error } = await client.rpc(name, rpcArgs.get(name));
      assert.ok(error && ["42501", "PGRST202"].includes(error.code), "Unexpected RPC privilege");
    }
  }
  console.log(
    "PASS four competing handlers, one provider call, private payload and service-only RPCs",
  );

  assert.equal(await post(action, owner, reduction), 200);
  const expiring = await requestOffer(owner, budget, { ttl: 2000, store: capture });
  await wait(Math.max(0, expiring.offer.expiresAtMs - Date.now() + 100));
  assert.equal(await post(action, owner, expiring), 409);
  // The server-side JavaScript may short-circuit. Check the database clock independently.
  assert.equal(
    checked(
      await service.rpc("consume_advisor_offer", rpcArgs.get("record_advisor_offer")),
      "expired offer",
    ),
    false,
  );
  const revoked = await requestOffer(viewer, budget);
  checked(
    await service
      .from("event_members")
      .update({ role: "guest_manager" })
      .eq("event_id", eventId)
      .eq("user_id", viewer.id)
      .select("id")
      .single(),
    "role change",
  );
  assert.equal(await post(action, viewer, revoked), 403);
  assert.equal(sent.length, 2);
  assert.equal(bound.length, 2);
  console.log("PASS preserved valid offer after mismatch, API and DB expiry, revoked permission");

  // Throw only AFTER the real API reports a successful atomic consumption.
  let commits = 0;
  const interrupted = server({
    store: {
      async rpc(name, args) {
        const reply = await service.rpc(name, args);
        if (name === "consume_advisor_offer" && !reply.error && reply.data === true) {
          commits++;
          throw Error("Connection lost after commit");
        }
        return reply;
      },
    },
  });
  const lost = await requestOffer(owner, budget);
  assert.equal(await post(interrupted, owner, lost), 503);
  assert.equal(commits, 1);
  assert.equal(await post(server(), owner, lost), 409);
  assert.equal(bound.length, 2);
  const denied = await requestOffer(owner, budget);
  assert.equal(await post(server({ bind: async () => null }), owner, denied), 409);
  assert.equal(await post(server(), owner, denied), 409);
  assert.equal(sent.length, 2);
  const failed = await requestOffer(owner, budget);
  const failing = server({
    bind:
      async () =>
      async (...args) => {
        sent.push(args);
        throw Error("Unknown provider outcome");
      },
  });
  assert.equal(await post(failing, owner, failed), 502);
  assert.equal(await post(server(), owner, failed), 409);
  assert.equal(sent.length, 3);
  console.log(
    "PASS no second attempt after lost commit reply, policy refusal or uncertain provider outcome",
  );

  async function subscription(plan, active) {
    checked(
      await service
        .from("subscriptions")
        .update({
          plan,
          [plan + "_expires_at"]: new Date(Date.now() + (active ? 1 : -1) * 86400000).toISOString(),
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
      "subscription",
    );
  }
  const beforeExpiry = sent.length;
  for (const plan of ["trial", "premium"]) {
    await subscription(plan, true);
    const before = await requestOffer(owner, budget);
    await subscription(plan, false);
    assert.equal(await post(action, owner, before), 403, "Expired plan must block approval");
    assert.equal(
      await post(action, owner, { ...budget, action: "quote" }),
      403,
      "Expired plan must block quote",
    );
    await subscription(plan, true);
    const changing = await requestOffer(owner, budget);
    const untilBind = server({
      bind: async () => {
        await subscription(plan, false);
        return provider;
      },
    });
    assert.equal(await post(untilBind, owner, changing), 403);
    await subscription(plan, true);
    assert.equal(await post(action, owner, changing), 409);
  }
  assert.equal(sent.length, beforeExpiry);
  console.log("PASS Trial and Premium expiry before quote, confirmation and provider dispatch");
} finally {
  await cleanupAccounts();
}
