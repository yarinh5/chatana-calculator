// With tests/local-browser-qa.mjs running, pass the isolated QA directory and Playwright root.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, service, chromium, checked, account, cleanupAccounts } = localAuthFixture(false);
const browser = await chromium.launch();
try {
  const owner = await account();
  const member = await account();
  const { id: eid } = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "find event",
  );
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", eid)
      .select("id")
      .single(),
    "set local Premium",
  );
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: eid,
    _email: member.email,
    _role: "event_manager",
  });
  const [accepted] = await member.rpc("accept_event_invitation", { _token: invitation.token });
  const changeRole = async (role) =>
    assert.equal(
      await owner.rpc("update_event_member_role", {
        _member_id: accepted.member_id,
        _role: role,
      }),
      true,
    );
  const expense = checked(
    await owner.client
      .from("expenses")
      .insert({ event_id: eid, name: "צילום", category: "QA", price: 1000 })
      .select("id")
      .single(),
    "create expense",
  );
  const payment = checked(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id: expense.id, amount: 350 })
      .select("id")
      .single(),
    "create payment",
  );
  const task = randomUUID();
  await owner.rpc("save_workspace_task", {
    _event_id: eid,
    _task_id: task,
    _expected_version: null,
    _title: "לוודא צילום",
    _due_date: null,
    _priority: "high",
    _status: "todo",
    _category: "QA",
    _template_key: null,
    _assignee_user_id: null,
    _vendor_id: null,
    _payment_id: payment.id,
  });
  const lookup = async (actor = owner) =>
    (await actor.rpc("list_workspace_tasks", { _event_id: eid }))[0];
  assert.equal((await lookup(member)).payment_id, null);
  assert.equal((await lookup()).payment_id, payment.id);

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(member.email);
  await page.locator('input[type="password"]').fill(member.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.getByLabel("בחירת Workspace").selectOption(eid);
  await page.waitForFunction(
    ([key, id]) => localStorage.getItem(key) === id,
    ["wb-active-workspace:" + member.id, eid],
  );
  await page.goto(app + "/tasks");
  const title = page.getByLabel("שם המשימה");
  const linked = page.getByRole("combobox", { name: /תשלום קשור/ });
  const submit = button("שמור שינויים");
  const reopen = async () => {
    await button("ערוך").click();
    await title.waitFor();
  };
  async function rename(text, expectedPayment) {
    await title.fill(text);
    await submit.click();
    await title.waitFor({ state: "hidden" });
    const stored = await lookup();
    assert.equal(stored.title, text);
    assert.ok(
      stored.payment_id === expectedPayment,
      "Editing the task must preserve an untouched payment",
    );
  }

  // Owner promotes the collaborator between opening and saving. No workspace refetch yet.
  await reopen();
  const setDate = button("הגדרת תאריך החתונה");
  assert.equal(await setDate.count(), 0, "Task access alone cannot change the wedding date");
  assert.ok(await linked.isDisabled());
  await changeRole("editor");
  await rename("לברר שעות צילום", payment.id);
  console.log("PASS masked task edit during promotion");

  await page.reload();
  await reopen();
  await setDate.waitFor();
  await linked.locator("option[value='" + payment.id + "']").waitFor({ state: "attached" });
  assert.equal(await linked.inputValue(), payment.id);
  await changeRole("event_manager");
  await rename("לתאם צילום", payment.id);
  console.log("PASS linked task edit during demotion");

  const refreshRole = async (role) => {
    await changeRole(role);
    const fetched = page.waitForResponse(
      (response) =>
        response.url().includes("/rpc/list_my_workspace_access") &&
        response.request().method() === "POST" &&
        response.ok(),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await fetched;
  };
  const waitForLink = async () => {
    await linked.locator("option[value='" + payment.id + "']").waitFor({ state: "attached" });
    await page.waitForFunction(
      (id) =>
        Array.from(document.querySelectorAll("select")).some(
          (el) => el.value === id && !el.matches(":disabled"),
        ),
      payment.id,
    );
  };
  await page.reload();
  await reopen();
  await title.fill("טיוטת תיאום");
  await refreshRole("editor");
  await waitForLink();
  assert.equal(await title.inputValue(), "טיוטת תיאום");
  await linked.selectOption("");
  await refreshRole("event_manager");
  const discard = button("ביטול שינוי השיוך המוסתר");
  await discard.waitFor();
  assert.ok(await submit.isDisabled());
  assert.ok(await linked.isDisabled());
  assert.ok(!(await page.content()).includes(payment.id));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await discard.click();
  assert.equal(await title.inputValue(), "טיוטת תיאום");
  await rename("טיוטת תיאום", payment.id);
  await reopen();
  await refreshRole("viewer");
  await page.getByText(/אין הרשאת עריכה או שהמנוי/).waitFor();
  assert.ok((await title.isDisabled()) && (await submit.isDisabled()));
  console.log("PASS role refresh, hidden payment, discard link change only, viewer read-only");

  await page.setViewportSize({ width: 1366, height: 840 });
  await refreshRole("editor");
  await waitForLink();
  await linked.selectOption("");
  await rename("צילום ללא שיוך", null);
  await reopen();
  await linked.selectOption(payment.id);
  await rename("צילום עם שיוך", payment.id);
  const stored = await lookup();
  assert.equal(stored.version, 6);
  const request = {
    _event_id: eid,
    _task_id: task,
    _expected_version: 6,
    _title: "לא לשמור",
    _due_date: null,
    _priority: "medium",
    _status: "todo",
    _category: "QA",
    _assignee_user_id: null,
    _change_payment: true,
    _payment_id: null,
    _change_vendor: false,
    _vendor_id: null,
  };
  async function reject(client, args, code) {
    const response = await client.rpc("edit_workspace_task", { ...request, ...args });
    assert.equal(response.error?.code, code);
    assert.deepEqual(await lookup(), stored);
  }
  await reject(member.client, { _expected_version: 5 }, "PT409");
  await reject(member.client, { _change_payment: false, _payment_id: payment.id }, "22023");
  await reject(member.client, { _change_vendor: true, _vendor_id: randomUUID() }, "22023");
  await changeRole("event_manager");
  await reject(member.client, {}, "42501");
  await reject(member.client, { _payment_id: payment.id }, "42501");
  await changeRole("viewer");
  await reject(member.client, { _change_payment: false }, "42501");
  const outsider = await account();
  await reject(outsider.client, { _change_payment: false }, "42501");
  console.log(
    "PASS explicit unlink/relink, stale version, invalid scope, manager, viewer and outsider",
  );

  // A masked null in a later version is not proof of unlink. Drop the rejection
  // after a concurrent owner edit and a role change, leaving all reads intact.
  await changeRole("editor");
  await page.reload();
  await reopen();
  await waitForLink();
  await linked.selectOption("");
  const replacement = checked(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id: expense.id, amount: 75 })
      .select("id")
      .single(),
    "replacement payment",
  );
  await owner.rpc("edit_workspace_task", {
    ...request,
    _title: stored.title,
    _priority: stored.priority,
    _payment_id: replacement.id,
  });
  await changeRole("event_manager");
  const replies = [];
  await page.route("**/rpc/edit_workspace_task", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    replies.push(response.status());
    await route.abort("failed");
  });
  await submit.click();
  await page.getByText(/לא התקבל אישור להסרת השיוך|המשימה נמצאה שמורה לאחר בדיקה חוזרת/).waitFor();
  assert.deepEqual(replies, [403]);
  assert.equal((await lookup()).payment_id, replacement.id);
  assert.ok(await title.isVisible(), "Masked readback cannot confirm an explicit unlink");
  assert.equal(await page.getByText(/המשימה נמצאה שמורה לאחר בדיקה חוזרת/).count(), 0);
  console.log("PASS unconfirmed unlink remains open on lost reply and masked readback");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
