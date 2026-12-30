import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizePhoneForWhatsapp, validateConfirmedCount } from "../src/lib/rsvp.ts";

test("one-off WhatsApp links use the same international destination as an imported contact", () => {
  assert.equal(normalizePhoneForWhatsapp("052-555-0123"), "972525550123");
  assert.equal(normalizePhoneForWhatsapp("00 44 7700 900123"), "447700900123");
  assert.equal(normalizePhoneForWhatsapp("+972 52 555 0123"), "972525550123");
  for (const number of [
    null,
    "0",
    "972",
    "0525550123 / 0525550124",
    "0525550123 ext 1",
    "525550123",
    "+9720525550123",
  ]) {
    assert.equal(normalizePhoneForWhatsapp(number), null);
  }
});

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
