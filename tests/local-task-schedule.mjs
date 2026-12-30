// node tests/local-task-schedule.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const useWebkit = process.argv.includes("--webkit");
const browser = await (useWebkit ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
const month = today.slice(0, 7);
const day = (n) => month + "-" + n;
const label = "לסגור טעימות";
const withReference = label + " " + "20261230".repeat(10);
let stage = "setup";

async function login(actor, mobile, sharedEvent) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  page.setDefaultTimeout(8000);
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(actor.email);
  await page.locator('input[type="password"]').fill(actor.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (sharedEvent) {
    await page.getByLabel("בחירת Workspace").selectOption(sharedEvent);
    await page.waitForFunction(
      ([key, id]) => localStorage.getItem(key) === id,
      ["wb-active-workspace:" + actor.id, sharedEvent],
    );
  }
  await page.goto(app + "/tasks");
  return page;
}

try {
  const owner = await account();
  const member = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: workspace.event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...scope,
    _email: member.email,
    _role: "editor",
  });
  await member.rpc("accept_event_invitation", { _token: invite.token });
  async function stored() {
    const rows = await member.rpc("list_workspace_tasks", scope);
    assert.equal(rows.length, 1);
    return rows[0];
  }
  stage = "owner creates task";
  const page = await login(owner, false);
  const writes = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/rpc\/(save|edit)_workspace_task$/.test(req.url()))
      writes.push(req.postDataJSON());
  });
  const title = page.getByLabel("שם המשימה");
  const due = page.getByLabel("תאריך יעד", { exact: true });
  const save = button(page, "שמור שינויים");
  const success = page.getByText("המשימה נשמרה.", { exact: true });
  await button(page, "משימה חדשה").click();
  await title.fill(label);
  await due.fill(day(12));
  await button(page, "שמור משימה").click();
  await success.waitFor();
  const original = await stored();
  assert.equal(original.due_date, day(12));
  assert.equal(writes.length, 1);
  await button(page, "לוח שנה").click();
  await button(page, label).click();
  await title.fill("לסגור טעימות יחד");
  if (!useWebkit) {
    stage = "incomplete edit must preserve the saved date";
    await due.focus();
    await due.press("Backspace");
    assert.equal(await due.evaluate((el) => el.validity.badInput), true);
    assert.equal(await due.inputValue(), "");
    await save.click();
    await page
      .getByRole("alert")
      .filter({ hasText: /השלימו תאריך/ })
      .waitFor();
    assert.equal(await success.count(), 0);
    assert.equal(await due.getAttribute("aria-invalid"), "true");
    assert.equal(writes.length, 1);
    assert.deepEqual(await stored(), original);
    assert.equal(await title.inputValue(), "לסגור טעימות יחד");
    assert.equal(await due.evaluate((el) => document.activeElement === el), true);
  }
  stage = "another editor follows the timeline on a phone";
  const phone = await login(member, true, workspace.event_id);
  const phoneTitle = phone.getByLabel("שם המשימה");
  const phoneDue = phone.getByLabel("תאריך יעד", { exact: true });
  const timeline = phone.getByLabel("ציר זמן משימות");
  await button(phone, "ציר זמן").click();
  await button(timeline, "ערוך").click();
  await phoneTitle.waitFor();
  assert.equal(await phoneDue.inputValue(), day(12));
  await phoneDue.fill(day(19));
  await button(phone, "שמור שינויים").click();
  await phoneTitle.waitFor({ state: "hidden" });
  const latest = await stored();
  assert.equal(latest.due_date, day(19));
  assert.equal(latest.version, original.version + 1);

  stage = "older draft cannot replace a partner's rescheduled deadline";
  await due.fill(day(20));
  await save.click();
  const conflict = page.getByRole("alert").filter({ hasText: /המשימה השתנתה במקום אחר/ });
  await conflict.waitFor();
  assert.equal(await title.inputValue(), "לסגור טעימות יחד");
  assert.equal(await due.inputValue(), day(20));
  assert.deepEqual(await stored(), latest);
  assert.equal(await success.count(), 0);
  await button(page, "ביטול").click();
  const dateButton = (p, n) =>
    button(
      p,
      "הצג את כל 1 המשימות של " + n + "/" + Number(month.slice(5)) + "/" + month.slice(0, 4),
    );
  await dateButton(page, 19).click();
  assert.equal(await dateButton(page, 12).count(), 0);
  await button(page, "ערוך").click();
  assert.equal(await due.inputValue(), day(19));
  await due.fill("");
  await save.click();
  await title.waitFor({ state: "hidden" });
  assert.equal((await stored()).due_date, null);
  await page.getByText("משימות ללא תאריך יעד (1)").waitFor();
  await button(page, "ציר זמן").click();
  await page.getByRole("heading", { name: "ללא תאריך יעד" }).waitFor();

  stage = "incomplete new deadline, draft replacement, and recovery";
  if (!useWebkit) {
    await button(page, "משימה חדשה").click();
    await title.fill("לברר עלויות");
    await due.fill(day(15));
    await due.focus();
    await due.press("Backspace");
    assert.equal(await due.evaluate((el) => el.validity.badInput), true);
    const before = writes.length;
    await button(page, "שמור משימה").click();
    await page
      .getByRole("alert")
      .filter({ hasText: /השלימו תאריך/ })
      .waitFor();
    assert.equal(writes.length, before);
    assert.equal(await title.inputValue(), "לברר עלויות");
    await button(page.getByLabel("ציר זמן משימות"), "ערוך").click();
    assert.equal(await title.inputValue(), label);
    stage = "undated task opened over another partial draft";
    assert.equal(await due.evaluate((el) => el.validity.badInput), false);
  } else {
    await button(page, "ערוך").click();
  }
  stage = "save a new deadline and a long reference, check mobile calendar";
  await title.fill(withReference);
  await due.fill(day(24));
  await save.click();
  await title.waitFor({ state: "hidden" });
  assert.equal((await stored()).due_date, day(24));
  assert.equal(writes.length, 4);
  stage = "wait for partner refresh in timeline";
  await button(phone, "רענן משימות").click();
  await timeline.getByText(withReference, { exact: true }).waitFor();
  const checkWidth = async () =>
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= 390));
  await checkWidth();
  stage = "expand rescheduled day";
  await button(phone, "לוח שנה").click();
  await checkWidth();
  await dateButton(phone, 24).click();
  await button(phone, "ערוך").waitFor();
  await checkWidth();
  assert.equal(await dateButton(phone, 19).count(), 0);
  stage = "open mobile calendar date edit";
  await button(phone, "ערוך").click();
  assert.equal(await phoneDue.inputValue(), day(24));
  await checkWidth();
  stage = "moving a long task to undated on mobile";
  await phoneDue.fill("");
  await button(phone, "שמור שינויים").click();
  await phoneTitle.waitFor({ state: "hidden" });
  await phone.getByText("משימות ללא תאריך יעד (1)").waitFor();
  await checkWidth();
  const finalTask = await stored();
  assert.equal(finalTask.due_date, null);
  assert.equal(finalTask.title, withReference);
  await button(phone, "ערוך").click();
  assert.equal(await phoneTitle.inputValue(), withReference);
  assert.equal(await phoneDue.inputValue(), "");
  await checkWidth();
  console.log(
    "PASS two task editors, Trial, deadline changes, conflict, intentional removal, calendar and timeline",
    useWebkit ? "WebKit" : "Chromium",
  );
} catch (error) {
  throw Error("Local task schedule failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
