import assert from "node:assert/strict";
import { test } from "node:test";
import { taskAssigneeOptions } from "../src/lib/task-assignees.ts";

const members = [
  { user_id: "partner", full_name: " בת הזוג ", email: "partner@example.test" },
  { user_id: "owner", full_name: "בעל האירוע", email: "owner@example.test" },
];

test("owner sees self and member choices without duplicate owner", () => {
  assert.deepEqual(taskAssigneeOptions("owner", "owner", members, true), [
    { id: "owner", label: "אני · בעל/ת האירוע" },
    { id: "partner", label: "בת הזוג" },
  ]);
});

test("collaborator sees self and owner but not manager-only member details", () => {
  assert.deepEqual(taskAssigneeOptions("partner", "owner", members, false), [
    { id: "partner", label: "אני" },
    { id: "owner", label: "בעל/ת האירוע" },
  ]);
});

test("missing identity does not expose member details", () => {
  assert.deepEqual(taskAssigneeOptions(null, "owner", members, true), []);
  assert.deepEqual(taskAssigneeOptions("partner", null, members, true), []);
});
