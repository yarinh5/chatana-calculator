import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildWhatsappMessage,
  invitationTitle,
  normalizePhoneForWhatsapp,
  validateConfirmedCount,
} from "../src/lib/rsvp.ts";

test("a personal link or token in a shared title never becomes another family's invitation", () => {
  const link = "https://example.invalid/rsvp/intended";
  for (const privateText of [
    "הזמנה https://example.invalid/rsvp/wrong",
    "x%2Frsvp%2Fwrong",
    "a".repeat(43),
  ]) {
    assert.equal(invitationTitle(privateText), "החתונה שלנו");
    const message = buildWhatsappMessage({ guestName: privateText, eventName: privateText, link });
    assert.ok(!message.includes(privateText));
    assert.equal(message.match(/\/rsvp\//gu)?.length, 1);
    assert.ok(message.endsWith(link));
  }
});

test("the invitation title is used verbatim and the personal link appears on its own line", () => {
  const link = "https://example.invalid/rsvp/example";
  const title = "יובל ושי מתחתנים";
  const lines = buildWhatsappMessage({ guestName: "משפחת כהן", eventName: title, link }).split(
    "\n",
  );
  assert.equal(lines[1], title);
  assert.equal(lines.at(-1), link);
  assert.equal(lines.filter((line) => line.includes(link)).length, 1);
});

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
