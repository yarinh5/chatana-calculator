import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseAdvisorReview } from "../src/lib/advisor-review.ts";
import { createAdvisorApprovals } from "../supabase/functions/_shared/advisor-approvals.ts";

const scope = { actorId: randomUUID(), eventId: randomUUID(), intent: { kind: "planning_gaps" } };
const quote = { action: "quote", eventId: scope.eventId, intent: scope.intent };
const terms = () => ({
  approvalId: randomUUID(),
  currency: "ILS",
  maxMinor: 0,
  expiresAtMs: Date.now() + 60000,
});

test("a zero-cost offer still needs explicit confirmation, without free text or identity", () => {
  const offer = terms();
  const confirm = { ...quote, action: "confirm", confirmed: true, offer };
  assert.deepEqual(parseAdvisorReview(confirm), {
    action: "confirm",
    question: { eventId: scope.eventId, intent: scope.intent },
    offer,
  });
  for (const change of [
    { action: "quote" },
    { confirmed: 1 },
    { confirmed: "true" },
    { basis: "manual" },
    { question: "שם של אורח" },
    { actorId: scope.actorId },
    { finance: {} },
  ])
    assert.equal(parseAdvisorReview({ ...confirm, ...change }), null);
});

test("reject malformed or stale server prices before persistence", async () => {
  for (const change of [
    { maxMinor: 0.5 },
    { maxMinor: -1 },
    { maxMinor: Number.MAX_SAFE_INTEGER + 1 },
    { maxMinor: NaN },
    { currency: "₪" },
    { expiresAtMs: 1 },
    { expiresAtMs: Number.MAX_SAFE_INTEGER },
    { privateData: "unexpected" },
  ]) {
    const api = createAdvisorApprovals(
      { rpc: () => assert.fail("invalid offer must never be stored") },
      { quote: async () => ({ ...terms(), ...change }) },
    );
    assert.equal(await api.quote(scope), null);
  }
});

test("unverified database acknowledgement does not authorize a provider or retry", async () => {
  for (const reply of [
    { data: "true", error: null },
    { data: null, error: null },
    { data: true, error: { code: "unexpected" } },
    { data: true },
  ]) {
    let calls = 0;
    const api = createAdvisorApprovals(
      {
        rpc: async () => {
          calls++;
          return reply;
        },
      },
      { bind: () => assert.fail("unverified claim") },
    );
    await assert.rejects(api.reserve(scope, terms()), /approval unavailable/);
    assert.equal(calls, 1);
  }
});
