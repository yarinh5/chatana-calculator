import assert from "node:assert/strict";
import { test } from "node:test";
import {
  currentExpiry,
  daysRemaining,
  deriveStatus,
  nextSubscriptionClockTickMs,
} from "../src/lib/subscription.ts";

const trial = {
  id: "subscription",
  event_id: "event",
  plan: "trial",
  trial_started_at: "2026-12-01T00:00:00.000Z",
  trial_expires_at: "2026-12-22T00:00:00.000Z",
  premium_started_at: null,
  premium_expires_at: null,
};

test("trial expiry schedules the idle clock transition to read only", () => {
  const expiry = currentExpiry(trial);
  const before = Date.parse(expiry) - 50;
  assert.equal(deriveStatus(trial, before), "trial_active");
  assert.equal(daysRemaining(expiry, before), 1);
  assert.equal(nextSubscriptionClockTickMs(expiry, before), 51);
  assert.equal(nextSubscriptionClockTickMs(expiry, before + 49), 2);
  assert.equal(deriveStatus(trial, before + 50), "trial_expired");
  assert.equal(daysRemaining(expiry, before + 50), 0);
  assert.equal(nextSubscriptionClockTickMs(expiry, before + 50), null);
});

test("premium expiry uses its own deadline and schedules the same transition", () => {
  const premium = {
    ...trial,
    plan: "premium",
    premium_started_at: "2026-12-01T00:00:00.000Z",
    premium_expires_at: "2027-12-01T00:00:00.000Z",
  };
  const expiry = currentExpiry(premium);
  const before = Date.parse(expiry) - 100;
  assert.equal(deriveStatus(premium, before), "premium_active");
  assert.equal(nextSubscriptionClockTickMs(expiry, before), 101);
  assert.equal(deriveStatus(premium, before + 100), "premium_expired");
  assert.equal(nextSubscriptionClockTickMs(expiry, before + 100), null);
});

test("day count schedules its next change before the expiry", () => {
  const expiry = currentExpiry(trial);
  const before = Date.parse(expiry) - 2.5 * 86400000;
  assert.equal(daysRemaining(expiry, before), 3);
  assert.equal(nextSubscriptionClockTickMs(expiry, before), 0.5 * 86400000 + 1);
  assert.equal(daysRemaining(expiry, before + 0.5 * 86400000), 2);
  assert.equal(nextSubscriptionClockTickMs(expiry, before + 0.5 * 86400000), 86400001);
});

test("missing, invalid, or expired deadlines do not create timers", () => {
  assert.equal(nextSubscriptionClockTickMs(null), null);
  assert.equal(nextSubscriptionClockTickMs("invalid"), null);
  assert.equal(
    nextSubscriptionClockTickMs(trial.trial_expires_at, Date.parse(trial.trial_expires_at) + 1),
    null,
  );
});
