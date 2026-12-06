import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendTaskPage,
  parseTaskMutation,
  parseWorkspaceTasks,
  taskMatchesReadback,
} from "../src/lib/task-persistence.ts";

const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const idA = "11111111-1111-4111-8111-111111111111";
const idB = "22222222-2222-4222-8222-222222222222";

function row(patch = {}) {
  return {
    id: idA,
    event_id: eventId,
    template_key: null,
    title: "לתאם ספק",
    due_date: "2027-06-01",
    priority: "high",
    status: "todo",
    category: "ספקים",
    assignee_user_id: null,
    vendor_id: null,
    payment_id: null,
    version: 1,
    ...patch,
  };
}

test("parses authorized task rows and masked links without inventing identities", () => {
  const [task] = parseWorkspaceTasks([row()], eventId);
  assert.equal(task.id, idA);
  assert.equal(task.vendorId, null);
  assert.equal(task.paymentId, null);
  assert.equal(task.version, 1);
  assert.throws(() => parseWorkspaceTasks([row({ event_id: idB })], eventId), /אירוע אחר/);
  assert.throws(
    () => parseWorkspaceTasks([row({ due_date: "2027-02-29" })], eventId),
    /אינם תקינים/,
  );
});

test("rejects incomplete or overlapping pages before showing partial task lists", () => {
  const first = parseWorkspaceTasks([row()], eventId);
  const second = parseWorkspaceTasks([row({ id: idB })], eventId);
  assert.deepEqual(
    appendTaskPage(first, second, 2).map((task) => task.id),
    [idA, idB],
  );
  assert.throws(() => appendTaskPage(first, first, 2), /סדר המשימות/);
  assert.throws(() => appendTaskPage(second, first, 2), /סדר המשימות/);
  assert.throws(() => appendTaskPage(first, second, 1), /ספירת המשימות/);
});

test("requires one matching mutation confirmation with a valid version", () => {
  assert.equal(parseTaskMutation([{ id: idA, version: 2 }], idA), 2);
  assert.throws(() => parseTaskMutation([], idA), /לא אומתה/);
  assert.throws(() => parseTaskMutation([{ id: idB, version: 2 }], idA), /אינו תואם/);
  assert.throws(() => parseTaskMutation([{ id: idA, version: 0 }], idA), /אינה תקינה/);
});

test("readback compares visible task fields and ignores links masked by authorization", () => {
  const [stored] = parseWorkspaceTasks([row()], eventId);
  const requested = { ...stored, vendorId: idB, paymentId: idB };
  assert.equal(taskMatchesReadback(requested, stored, false, false), true);
  assert.equal(taskMatchesReadback(requested, stored, true, false), false);
  assert.equal(
    taskMatchesReadback({ ...requested, title: "משימה אחרת" }, stored, false, false),
    false,
  );
});
