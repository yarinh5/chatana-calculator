import test from "node:test";
import assert from "node:assert/strict";
import { giftCashBalance } from "./gift-balance.ts";

const data = {
  event_id: "event",
  as_of: "2026-12-29",
  recorded_agorot: 1030,
  received_agorot: 30,
  pending_checks_agorot: 600,
  future_gifts_agorot: 400,
  undated_agorot: 5,
  paid_agorot: 20,
  future_payments_agorot: 1250,
};
const project = (patch = {}, allowed = true) =>
  giftCashBalance({ ...data, ...patch }, "event", allowed);

test("cash result uses only received gifts and paid expenses, without rounding or double-counting", () => {
  assert.deepEqual(project(), {
    asOf: "2026-12-29",
    recorded: 10.3,
    received: 0.3,
    pendingChecks: 6,
    futureGifts: 4,
    undated: 0.05,
    payments: { paid: 0.2, future: 12.5, net: 0.1 },
  });
  assert.equal(project({ paid_agorot: 31 }).payments.net, -0.01);
  assert.equal(project({ paid_agorot: 30 }).payments.net, 0);
  assert.equal(project({ paid_agorot: 0 }).payments.net, 0.3);
  assert.equal(
    project({ received_agorot: 0, recorded_agorot: 1000, undated_agorot: 0 }).payments.net,
    -0.2,
  );
});
test("client and server each suppress payment amounts and results without hiding gift totals", () => {
  for (const report of [
    project({}, false),
    project({ paid_agorot: null, future_payments_agorot: null }),
  ]) {
    assert.equal(report.payments, null);
    assert.equal(report.received, 0.3);
  }
});
test("bad scopes, precision loss, and incomplete rows never produce a cash result", () => {
  for (const patch of [
    { event_id: "other" },
    { as_of: "2026-02-30" },
    { as_of: null },
    { undated_agorot: 31 },
    { recorded_agorot: 1031 },
    { pending_checks_agorot: -1 },
    { paid_agorot: null },
    { future_payments_agorot: null },
    { paid_agorot: 1.1 },
    { paid_agorot: NaN },
    { paid_agorot: Number.MAX_SAFE_INTEGER + 1 },
    { paid_agorot: "0" },
    { received_agorot: null },
    { future_gifts_agorot: undefined },
    { recorded_agorot: Infinity },
  ])
    assert.throws(() => project(patch));
});
