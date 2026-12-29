import assert from "node:assert/strict";
import test from "node:test";
import { buildScenarioBaseline } from "./scenario-baseline.ts";
import { calculateBreakEvenAttendees, simulateScenario } from "./scenario-domain.ts";

const settings = {
  total_invited: 120,
  attendance_rate: 75,
  reserve: 5,
  avg_envelope_price: 400,
};
const ready = (data) => ({ status: "ready", data });
const denied = (reason = "אין הרשאה") => ({ status: "unavailable", reason });

test("uses only a saved valid event budget and keeps an explicit zero", () => {
  const baseline = (budget) =>
    buildScenarioBaseline({
      settings: denied(),
      groups: denied(),
      expenses: denied(),
      budget,
    }).budget;

  assert.equal(baseline(ready(120000)).value, 120000);
  assert.match(baseline(ready(120000)).source, /יעד אירוע שמור/);
  assert.equal(baseline(ready(0)).value, 0);
  assert.equal(baseline(ready(null)).value, null);
  assert.match(baseline(ready(null)).reason, /לא נשמר/);
  assert.equal(baseline(ready(-1)).value, null);
  assert.match(baseline(ready(-1)).reason, /אינו תקין/);
  assert.equal(baseline(denied("טעינת המקור נכשלה")).value, null);
  assert.match(baseline(denied("טעינת המקור נכשלה")).reason, /נכשלה/);
});

test("manual budget count wins over a partially filled list and preserves zero", () => {
  const manual = (saved, groups) =>
    buildScenarioBaseline({
      settings: saved,
      expenses: ready([]),
      groups,
      preferList: false,
    }).invitedGuests;
  const list = ready([{ group_size: 5 }]);
  assert.equal(manual(ready(settings), list).value, 120);
  assert.match(manual(ready(settings), list).source, /חישוב ידני/);
  assert.equal(manual(ready({ ...settings, total_invited: 0 }), list).value, 0);
  assert.equal(manual(ready(settings), denied()).value, 120);
  for (const source of [
    denied(),
    ready(null),
    ready({ ...settings, total_invited: 1.5 }),
    ready({ ...settings, total_invited: -1 }),
  ]) {
    assert.equal(manual(source, list).value, null);
  }
});

test("manual planning still honors separately authorized complete attendance", () => {
  const data = {
    settings: ready(settings),
    expenses: ready([]),
    preferList: false,
    groups: ready([{ group_size: 5, arrived: true, arrived_count: 2, can_view_attendance: true }]),
  };
  assert.equal(buildScenarioBaseline(data).actualGuests.value, null);
  const premium = buildScenarioBaseline({ ...data, attendanceAllowed: true });
  assert.equal(premium.invitedGuests.value, 120);
  assert.equal(premium.actualGuests.value, 2);
});

test("splits the saved fixed total and vendor portion before converting back to shekels", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(settings),
    groups: ready([]),
    expenses: ready([
      { id: "venue", price: 0, meal_price: 0.1, vendor_id: "hall" },
      { id: "drink", price: 0, meal_price: 0.2, vendor_id: null },
      { id: "photo", price: 9000.02, meal_price: null, vendor_id: "v" },
      { id: "music", price: 123.45, meal_price: null, vendor_id: null },
    ]),
  });
  assert.equal(baseline.fixedCosts.value, 123.45);
  assert.equal(baseline.vendorCosts.value, 9000.02);
  assert.equal(baseline.mealPrice.value, 0.3);
});

test("maps saved settings, guest groups and expenses without inventing an event budget", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(settings),
    groups: ready([{ group_size: 2 }, { group_size: 3 }]),
    expenses: ready([
      { id: "meal", price: 0, meal_price: 100, vendor_id: "venue" },
      { id: "fixed-vendor", price: 500, meal_price: null, vendor_id: "photo" },
      { id: "fixed-other", price: 200, meal_price: null, vendor_id: null },
    ]),
  });
  assert.equal(baseline.invitedGuests.value, 5);
  assert.match(baseline.invitedGuests.source, /רשימת מוזמנים/);
  assert.equal(baseline.attendanceRate.value, 75);
  assert.equal(baseline.mealPrice.value, 100);
  assert.equal(baseline.reserveGuests.value, 5);
  assert.equal(baseline.vendorCosts.value, 500);
  assert.equal(baseline.fixedCosts.value, 200);
  assert.equal(baseline.budget.value, null);
  assert.equal(baseline.actualGuests.value, null);
  const result = simulateScenario({
    invitedGuests: baseline.invitedGuests.value,
    attendanceRate: baseline.attendanceRate.value / 100,
    mealPrice: baseline.mealPrice.value,
    reserveGuests: baseline.reserveGuests.value,
    extraCostPerAttendee: baseline.extraCostPerAttendee.value,
    vendorCosts: baseline.vendorCosts.value,
    fixedCosts: baseline.fixedCosts.value,
    averageGift: baseline.averageGift.value,
    budget: 0,
  });
  assert.equal(result.expectedExpenses, 1600); // 4 attendees * 100 + 500 + 700
  const alternative = simulateScenario({
    invitedGuests: baseline.invitedGuests.value,
    attendanceRate: baseline.attendanceRate.value / 100,
    mealPrice: 120,
    reserveGuests: baseline.reserveGuests.value,
    extraCostPerAttendee: 0,
    vendorCosts: baseline.vendorCosts.value,
    fixedCosts: baseline.fixedCosts.value,
    averageGift: baseline.averageGift.value,
    budget: 0,
  });
  assert.equal(alternative.expectedExpenses, 1780); // 9 charged meals * 120 + 700 fixed
  assert.equal(
    calculateBreakEvenAttendees({
      mealPrice: 120,
      reserveGuests: 5,
      extraCostPerAttendee: 0,
      vendorCosts: 500,
      fixedCosts: 200,
      averageGift: 400,
    }),
    5,
  );
});

test("falls back to saved budget settings when no invitation groups exist", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(settings),
    groups: ready([]),
    expenses: ready([]),
  });
  assert.equal(baseline.invitedGuests.value, 120);
  assert.match(baseline.invitedGuests.source, /הגדרות אורחים/);
  assert.equal(baseline.mealPrice.value, 0);
  assert.equal(baseline.fixedCosts.value, 0);
});

test("does not publish saved settings as the guest count while an authorized list is unavailable", () => {
  const loading = buildScenarioBaseline({
    settings: ready(settings),
    groups: denied("המקור עדיין נטען"),
    expenses: ready([]),
  });
  assert.equal(loading.invitedGuests.value, null);
  assert.match(loading.invitedGuests.reason, /עדיין נטען/);

  const failed = buildScenarioBaseline({
    settings: ready(settings),
    groups: denied("טעינת המקור נכשלה"),
    expenses: ready([]),
  });
  assert.equal(failed.invitedGuests.value, null);
  assert.match(failed.invitedGuests.reason, /נכשלה/);

  const noGuestPermission = buildScenarioBaseline({
    settings: ready(settings),
    groups: denied("אין הרשאת צפייה במקור הזה"),
    expenses: ready([]),
    allowSettingsWhenGroupsUnavailable: true,
  });
  assert.equal(noGuestPermission.invitedGuests.value, 120);
  assert.match(noGuestPermission.invitedGuests.source, /הגדרות אורחים/);
});

test("never turns denied or missing source into a guessed number", () => {
  const baseline = buildScenarioBaseline({
    settings: denied(),
    groups: denied(),
    expenses: denied(),
  });
  assert.equal(baseline.invitedGuests.value, null);
  assert.equal(baseline.attendanceRate.value, null);
  assert.equal(baseline.averageGift.value, null);
  assert.equal(baseline.mealPrice.value, null);
  assert.equal(baseline.fixedCosts.value, null);
  assert.equal(baseline.vendorCosts.value, null);
});

test("invalid and ambiguous records fail closed", () => {
  const invalidGroup = buildScenarioBaseline({
    settings: ready(settings),
    groups: ready([{ group_size: 0 }]),
    expenses: ready([{ id: "x", price: -1, meal_price: null, vendor_id: null }]),
  });
  assert.equal(invalidGroup.invitedGuests.value, null);
  assert.equal(invalidGroup.fixedCosts.value, null);
  const duplicateExpenses = buildScenarioBaseline({
    settings: ready(settings),
    groups: ready([]),
    expenses: ready([
      { id: "x", price: 100, meal_price: null, vendor_id: null },
      { id: "x", price: 100, meal_price: null, vendor_id: null },
    ]),
  });
  assert.equal(duplicateExpenses.fixedCosts.value, null);
});

test("without vendor linkage capability, fixed total is complete but breakdown is not claimed", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(settings),
    groups: denied(),
    expenses: ready([{ id: "x", price: 500, meal_price: null }]),
  });
  assert.equal(baseline.vendorCosts.value, 0);
  assert.match(baseline.vendorCosts.source, /אין פירוק ספקים/);
  assert.equal(baseline.fixedCosts.value, 500);
});

test("missing reserve blocks the variable-cost scenario when per-guest costs are saved", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(null),
    groups: ready([]),
    expenses: ready([{ id: "meal", price: 0, meal_price: 100, vendor_id: null }]),
  });
  assert.equal(baseline.mealPrice.value, 100);
  assert.equal(baseline.reserveGuests.value, null);
  assert.equal(baseline.fixedCosts.value, 0);
  assert.equal(baseline.attendanceRate.value, null);
});

test("uses recorded arrivals only after every invitation group has an attendance decision", () => {
  const baseline = buildScenarioBaseline({
    settings: ready(settings),
    expenses: ready([]),
    groups: ready([
      { group_size: 2, arrived: true, arrived_count: 1, can_view_attendance: true },
      { group_size: 3, arrived: true, arrived_count: null, can_view_attendance: true },
      { group_size: 2, arrived: false, arrived_count: 0, can_view_attendance: true },
    ]),
    attendanceAllowed: true,
  });
  assert.equal(baseline.actualGuests.value, 4);
  assert.match(baseline.actualGuests.source, /רישום הגעה שמור/);
  assert.equal(baseline.invitedGuests.value, 7);
});

test("does not infer actual guests from incomplete, empty, masked or trial attendance", () => {
  const complete = [
    { group_size: 2, arrived: true, arrived_count: 1, can_view_attendance: true },
    { group_size: 3, arrived: false, arrived_count: 0, can_view_attendance: true },
  ];
  const baseline = (groups, attendanceAllowed = true) =>
    buildScenarioBaseline({
      settings: ready(settings),
      expenses: ready([]),
      groups,
      attendanceAllowed,
    });
  assert.equal(baseline(ready(complete), false).actualGuests.value, null);
  assert.equal(
    baseline(ready([{ ...complete[0], arrived: null }, complete[1]])).actualGuests.value,
    null,
  );
  assert.equal(
    baseline(ready([{ ...complete[0], can_view_attendance: false }, complete[1]])).actualGuests
      .value,
    null,
  );
  assert.equal(baseline(ready([])).actualGuests.value, null);
  assert.equal(baseline(denied()).actualGuests.value, null);
  assert.equal(baseline(ready(complete), false).invitedGuests.value, 5);
});

test("rejects inconsistent attendance rather than showing a partial actual total", () => {
  const baseline = (group) =>
    buildScenarioBaseline({
      settings: ready(settings),
      expenses: ready([]),
      groups: ready([group]),
      attendanceAllowed: true,
    });
  const visible = { group_size: 2, can_view_attendance: true };
  for (const group of [
    { ...visible, arrived: true, arrived_count: 3 },
    { ...visible, arrived: true, arrived_count: 0 },
    { ...visible, arrived: false, arrived_count: 1 },
    { ...visible, group_size: 0, arrived: true, arrived_count: 1 },
  ]) {
    assert.equal(baseline(group).actualGuests.value, null);
  }
});
