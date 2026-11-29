import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveGuestCountSource } from "./guest-count-source.ts";

const source = {
  preferList: true,
  canViewList: true,
  listLoading: false,
  listError: false,
  listInvited: 80,
  manualInvited: 250,
};

test("uses the complete guest list when synchronization is selected", () => {
  assert.deepEqual(resolveGuestCountSource(source), { status: "linked", invited: 80 });
  assert.deepEqual(resolveGuestCountSource({ ...source, preferList: false }), {
    status: "manual",
    invited: 250,
  });
});

test("never substitutes the manual count during guest-list loading or failure", () => {
  assert.deepEqual(resolveGuestCountSource({ ...source, listLoading: true }), {
    status: "loading",
    invited: null,
  });
  assert.deepEqual(resolveGuestCountSource({ ...source, listError: true }), {
    status: "error",
    invited: null,
  });
  assert.deepEqual(resolveGuestCountSource({ ...source, listInvited: Number.NaN }), {
    status: "error",
    invited: null,
  });
  assert.deepEqual(resolveGuestCountSource({ ...source, canViewList: false }), {
    status: "permission",
    invited: null,
  });
});

test("an empty but successful guest list keeps the existing manual calculation", () => {
  assert.deepEqual(resolveGuestCountSource({ ...source, listInvited: 0 }), {
    status: "manual",
    invited: 250,
  });
});
