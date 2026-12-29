import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfirmedCount } from "../src/lib/rsvp.ts";

test("a partial RSVP is a whole number strictly inside the invitation size", () => {
  const check = (count, groupSize = 4) =>
    validateConfirmedCount("partially_confirmed", groupSize, count);
  for (const value of [null, 0, -1, 4, 5, Number.NaN, Infinity]) assert.ok(check(value));
  for (const value of [1.5, 2.1]) assert.match(check(value), /שלם/);
  for (const value of [1, 2, 3]) assert.equal(check(value), null);
  assert.ok(check(1, 1));
});

test("switching away from partial ignores the previous count input", () => {
  for (const status of ["declined", "confirmed", "sent", "awaiting_response", "not_sent"]) {
    assert.equal(validateConfirmedCount(status, 4, 1.5), null);
  }
});
