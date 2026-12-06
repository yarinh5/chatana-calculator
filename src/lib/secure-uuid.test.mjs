import assert from "node:assert/strict";
import test from "node:test";
import { newSecureUuid } from "./secure-uuid.ts";

test("secure UUID works when randomUUID is unavailable on LAN HTTP", () => {
  const source = {
    getRandomValues(bytes) {
      bytes.fill(0x42);
      return bytes;
    },
  };
  assert.match(
    newSecureUuid(source),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("secure UUID fails closed without cryptographic randomness", () => {
  assert.throws(() => newSecureUuid({}), /מזהה מאובטח/u);
});
