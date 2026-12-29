import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_VENDOR_FORM,
  formatVendorQuote,
  normalizeVendorForm,
  canMergeVendorChanges,
  matchesVendorFields,
} from "./vendors.ts";

function withQuote(initial_quote) {
  return { ...EMPTY_VENDOR_FORM, business_name: "ספק", category: "צילום", initial_quote };
}

test("vendor quote accepts shekels and whole agorot without changing the submitted value", () => {
  for (const [input, expected] of [
    ["", null],
    ["0", 0],
    ["12", 12],
    ["12.34", 12.34],
  ]) {
    const result = normalizeVendorForm(withQuote(input));
    assert.equal(result.error, null, input);
    assert.equal(result.payload.initial_quote, expected, input);
  }
});

test("vendor quote rejects a fraction of an agora or ambiguous numeric input", () => {
  for (const input of ["0.001", "12.345", "1e3", "-1", "12,34", "90071992547410"]) {
    assert.ok(normalizeVendorForm(withQuote(input)).error, input);
  }
});

test("vendor quote display preserves stored fractional values", () => {
  assert.match(formatVendorQuote(12.34), /12\.34/u);
  assert.match(formatVendorQuote(0.001), /0\.001/u);
});

test("a vendor quote must retain precisely the agorot that were entered", () => {
  assert.ok(normalizeVendorForm(withQuote("80000000000000.01")).error);
  assert.equal(
    normalizeVendorForm(withQuote("80000000000000.02")).payload.initial_quote,
    80000000000000.02,
  );
});

test("vendor receipts match all normalized fields, including nullable and boolean values", () => {
  const { payload } = normalizeVendorForm(withQuote("120.30"));
  const row = { ...payload, id: "v", event_id: "e", updated_at: "t" };
  assert.ok(matchesVendorFields(row, payload));
  for (const change of [
    { initial_quote: 120 },
    { notes: "changed" },
    { is_required: true },
    { status: "cancelled" },
    { email: "v@example.test" },
  ]) {
    assert.equal(matchesVendorFields({ ...row, ...change }, payload), false);
  }
});

test("vendor patches can merge only untouched fields in one workspace and row", () => {
  const original = { ...normalizeVendorForm(withQuote("10")).payload, id: "v", event_id: "e" };
  const patch = { status: "booked", notes: "חדש" };
  assert.ok(
    canMergeVendorChanges(original, { ...original, is_required: true, initial_quote: 20 }, patch),
  );
  for (const change of [
    { id: "other" },
    { event_id: "other" },
    { status: "cancelled" },
    { notes: "existing" },
  ]) {
    assert.equal(canMergeVendorChanges(original, { ...original, ...change }, patch), false);
  }
});
