import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildWhatsappMessage,
  expectedRsvpReply,
  invitationTitle,
  normalizePhoneForWhatsapp,
  rsvpLinkChangePrompt,
  validateConfirmedCount,
  verifyRsvpReply,
} from "../src/lib/rsvp.ts";

test("replacement and revocation identify the current group and preserve phone direction", () => {
  const row = { guest_name: "משפחת\nכהן\u202e", guest_phone: "050-000-1273", group_size: 3 };
  for (const action of ["issue", "revoke"]) {
    const prompt = rsvpLinkChangePrompt(row, action);
    assert.ok(prompt.startsWith("\u2068משפחת כהן\u2069 · \u2066+972500001273\u2069\n"));
    assert.ok(prompt.includes(action === "issue" ? "קישור חדש" : "לבטל"));
  }
});

test("link confirmation never suggests a malformed destination or echoes a personal link", () => {
  const prompt = rsvpLinkChangePrompt(
    { guest_name: "https://example.test/rsvp/private", guest_phone: "052-000", group_size: 4 },
    "revoke",
  );
  assert.ok(prompt.includes("ללא טלפון תקין · הוזמנו 4"));
  assert.doesNotMatch(prompt, /052|example|private/);
});

const before = {
  status: "partially_confirmed",
  group_size: 4,
  confirmed_count: 2,
  note: "הערה",
  dietary_notes: "טבעוני",
  rsvp_collect_dietary: true,
};
const draft = {
  status: "partially_confirmed",
  confirmedCount: 2,
  note: "   ",
  dietaryNotes: "  ללא גלוטן  ",
};
const latest = { ...before, note: null, dietary_notes: "  ללא גלוטן  " };

test("RSVP verification requires a visible change and the entire intended reply", () => {
  assert.equal(verifyRsvpReply(before, draft, latest), "verified");
  assert.equal(verifyRsvpReply(before, draft, before), "unchanged");
  assert.equal(verifyRsvpReply(latest, draft, latest), "unchanged");
  for (const mismatch of [
    { note: "\n" },
    { dietary_notes: "ללא גלוטן" },
    { confirmed_count: 1 },
    { group_size: 5 },
    { status: "declined" },
    { rsvp_collect_dietary: false },
  ]) {
    assert.equal(verifyRsvpReply(before, draft, { ...latest, ...mismatch }), "conflict");
  }
});

test("acknowledged edits distinguish a repeated save from a guest restoring the original answer", () => {
  assert.equal(verifyRsvpReply(latest, draft, latest, "saved"), "verified");
  assert.equal(verifyRsvpReply(before, draft, before, "saved"), "conflict");
  assert.equal(verifyRsvpReply(before, draft, latest, "saved"), "verified");
  assert.equal(
    verifyRsvpReply(before, draft, { ...latest, confirmed_count: 3 }, "saved"),
    "conflict",
  );
});

test("RSVP verification respects the public masking contract and ignores contact updates", () => {
  const first = { ...before, status: "not_sent", confirmed_count: null, note: null };
  const afterContact = { ...first, status: "sent", dietary_notes: "changed but hidden" };
  const old = expectedRsvpReply(first, false);
  const current = expectedRsvpReply(afterContact, false);
  assert.equal(verifyRsvpReply(old, draft, current), "unchanged");
  const accepted = expectedRsvpReply({ ...latest, status: "confirmed", confirmed_count: 4 }, false);
  assert.equal(verifyRsvpReply(old, { ...draft, status: "confirmed" }, accepted), "verified");
  assert.equal(verifyRsvpReply(old, { ...draft, status: "declined" }, accepted), "conflict");
});

test("manual replies keep the host's exact status even before a guest has answered", () => {
  const old = expectedRsvpReply({ ...before, guest_id: "group" }, true);
  const stored = expectedRsvpReply(
    { ...latest, guest_id: "group", status: "awaiting_response", confirmed_count: null },
    true,
  );
  assert.equal(verifyRsvpReply(old, { ...draft, status: "awaiting_response" }, stored), "verified");
  assert.equal(verifyRsvpReply(old, { ...draft, status: "sent" }, stored), "conflict");
});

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
