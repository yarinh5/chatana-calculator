import assert from "node:assert/strict";
import test from "node:test";
import { newContactImportRequestId } from "./contact-import-request.ts";

test("contact import UUID v4 works with getRandomValues and without randomUUID", () => {
  let calls = 0;
  const source = {
    getRandomValues(bytes) {
      calls += 1;
      bytes.fill(calls);
      return bytes;
    },
  };
  const first = newContactImportRequestId(source);
  const second = newContactImportRequestId(source);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
  assert.equal(calls, 2);
});

test("contact import fails closed when secure randomness is unavailable", () => {
  assert.throws(() => newContactImportRequestId({}), /מזהה מאובטח/u);
});
