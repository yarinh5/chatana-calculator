import assert from "node:assert/strict";
import test from "node:test";
import { guestTableLabel, guestTableNumbers } from "./seating-wedding-day.ts";

const plan = {
  tables: [
    { id: "table-b", number: 8 },
    { id: "table-a", number: 2 },
  ],
  objects: [{ notes: "internal notes must not appear" }],
  assignments: [
    { id: "first", tableId: "table-b", guestId: "group", count: 1 },
    { id: "second", tableId: "table-a", guestId: "group", count: 2 },
    { id: "third", tableId: "table-b", guestId: "group", count: 1 },
  ],
};

test("reception shows unique sorted table numbers for split invitation groups", () => {
  const numbers = guestTableNumbers(plan, ["group", "unassigned"]);
  assert.deepEqual(numbers.group, [2, 8]);
  assert.equal(numbers.unassigned, undefined);
  assert.equal(guestTableLabel(numbers.group), "שולחנות 2, 8");
  assert.equal(guestTableLabel([8]), "שולחן 8");
  assert.equal(guestTableLabel([]), "טרם שובצו לשולחן");
  assert.equal(JSON.stringify(numbers).includes("internal notes"), false);
});

test("reception rejects a stale guest list or broken table references", () => {
  assert.throws(() => guestTableNumbers(plan, ["other"]));
  assert.throws(() => guestTableNumbers(plan, ["group", "group"]));
  assert.throws(() =>
    guestTableNumbers({ ...plan, assignments: [{ ...plan.assignments[0], tableId: "missing" }] }, [
      "group",
    ]),
  );
  assert.throws(() =>
    guestTableNumbers(
      {
        ...plan,
        tables: [
          { id: "table-a", number: 8 },
          { id: "table-b", number: 8 },
        ],
      },
      ["group"],
    ),
  );
});
