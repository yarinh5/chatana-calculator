// node tests/local-task-sync.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const taskTitle = "לסגור שעות צילום";
const rpc = API_URL + "/rest/v1/rpc/list_workspace_tasks";
let stage = "setup";

try {
  const owner = await account();
  const peer = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...scope,
    _email: peer.email,
    _role: "editor",
  });
  await peer.rpc("accept_event_invitation", { _token: invite.token });
  const task = { ...scope, _task_id: randomUUID() };
  await peer.rpc("save_workspace_task", {
    ...task,
    _expected_version: null,
    _title: taskTitle,
    _due_date: "2020-08-20",
    _priority: "high",
    _status: "todo",
    _category: "צילום",
    _template_key: null,
    _assignee_user_id: null,
    _vendor_id: null,
    _payment_id: null,
  });
  const stored = async () => {
    const rows = await peer.rpc("list_workspace_tasks", scope);
    assert.equal(rows.length, 1);
    return rows[0];
  };
  async function setByPeer(status) {
    const { version } = await stored();
    await peer.rpc("set_workspace_task_status", {
      ...task,
      _expected_version: version,
      _status: status,
    });
    assert.equal((await stored()).status, status);
  }
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  context.setDefaultTimeout(9000);
  await context.route("**/*", (r) =>
    [app, API_URL].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
  );
  await context.clock.install();
  const dashboard = await context.newPage();
  stage = "login";
  await dashboard.goto(app + "/login");
  await dashboard.locator("input[type=email]").fill(owner.email);
  await dashboard.locator("input[type=password]").fill(owner.password);
  await button(dashboard, "התחבר").click();
  await dashboard.waitForURL(app + "/dashboard");
  const overview = dashboard.getByRole("region", { name: "התקדמות המשימות" });
  const overdue = (n) =>
    overview
      .getByText("באיחור", { exact: true })
      .locator("..")
      .getByText(String(n), { exact: true });
  const dashboardLink = dashboard
    .getByRole("region", { name: "התראות באירוע" })
    .getByText(taskTitle, { exact: true });
  stage = "overdue in dashboard and notification center";
  await overdue(1).waitFor();
  await dashboardLink.waitFor();
  const notices = await context.newPage();
  await notices.goto(app + "/notifications");
  const notification = notices.getByText(taskTitle, { exact: true });
  await notification.waitFor();
  await notices.getByLabel("סוג התראה").selectOption("task");
  const tasks = await context.newPage();
  let reads = 0;
  tasks.on("request", (req) => {
    if (req.method() === "POST" && req.url().startsWith(rpc)) reads++;
  });
  await tasks.goto(app + "/tasks");
  const card = tasks.getByRole("article").filter({ hasText: taskTitle });
  const status = card.getByLabel("שנה מצב של " + taskTitle);
  const done = card.getByText("הושלמה", { exact: true }).filter({ visible: true });
  const late = card.getByText("באיחור", { exact: true });
  await late.waitFor();
  assert.equal(await status.inputValue(), "todo");
  const initialReads = reads;

  stage = "partner completes overdue task, all three tabs refresh";
  await setByPeer("done");
  await context.clock.fastForward(61000);
  await overdue(0).waitFor();
  await notices.getByText("אין התראות מאומתות לתצוגה הזו.", { exact: true }).waitFor();
  await dashboardLink.waitFor({ state: "hidden" });
  assert.equal(await notification.count(), 0);
  stage = "task list updates without navigation after partner completes";
  await done.first().waitFor({ timeout: 3000 });
  assert.equal(await status.inputValue(), "done");
  assert.equal(await late.count(), 0);
  assert.equal(reads, initialReads + 1);
  const visible = () =>
    tasks.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  const reconnect = () => tasks.evaluate(() => window.dispatchEvent(new Event("online")));
  const title = tasks.getByLabel("שם המשימה");
  const due = tasks.getByLabel("תאריך יעד", { exact: true });
  const waitForSignal = async (signal) =>
    assert.equal(await Promise.race([signal.promise, tasks.waitForTimeout(5000)]), true);
  const delayedRead = async (trigger, runWhileHeld, outcome = "apply") => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const settled = Promise.withResolvers();
    const before = reads;
    await tasks.route(
      rpc + "?*",
      async (route) => {
        const response = await route.fetch();
        started.resolve(response.ok());
        await release.promise;
        try {
          if (outcome === "cancel-error")
            await route.fulfill({ status: 403, json: { message: "QA_OLD_READ" } });
          else await route.fulfill({ response });
        } finally {
          const received = await route.request().response();
          settled.resolve(outcome === "apply" ? received?.ok() : received === null);
        }
      },
      { times: 1 },
    );
    try {
      await trigger();
      await waitForSignal(started);
      await runWhileHeld(before);
    } finally {
      release.resolve();
    }
    await waitForSignal(settled);
  };

  stage = "peer reopens task while owner edits; timer and return coalesce";
  await button(card, "ערוך").click();
  const draft = "לבדוק שוב עם הצלם";
  await title.fill(draft);
  if (!mobile) {
    await due.focus();
    await due.press("Backspace");
    assert.equal(await due.evaluate((el) => el.validity.badInput), true);
  }
  const activeInput = mobile ? title : due;
  const checkDraft = async () => {
    assert.equal(await title.inputValue(), draft);
    assert.ok(await activeInput.isEnabled());
    assert.ok(await activeInput.evaluate((el) => document.activeElement === el));
    if (!mobile) assert.equal(await due.evaluate((el) => el.validity.badInput), true);
  };
  await setByPeer("todo");
  await delayedRead(visible, async (before) => {
    await reconnect();
    await context.clock.fastForward(61000);
    await overdue(1).waitFor();
    await dashboardLink.waitFor();
    await notification.waitFor();
    assert.equal(await notification.count(), 1);
    assert.equal(reads, before + 1);
    assert.equal(await status.inputValue(), "done");
    await checkDraft();
  });
  await late.waitFor();
  await checkDraft();
  assert.equal(await status.inputValue(), "todo");
  if (!mobile) await due.fill("2020-08-20");
  await button(tasks, "שמור שינויים").click();
  await tasks
    .getByRole("alert")
    .filter({ hasText: /המשימה השתנתה במקום אחר/ })
    .waitFor();
  assert.equal(await title.inputValue(), draft);
  assert.equal((await stored()).title, taskTitle);
  await button(tasks, "ביטול").click();
  await dashboard.close();
  await notices.close();

  stage = "failed background refresh leaves last list read-only until recovery";
  const warning = tasks.getByRole("alert").filter({ hasText: /לא הצלחנו לרענן את המשימות/ });
  await tasks.route(
    rpc + "?*",
    (route) => route.fulfill({ status: 403, json: { message: "QA_UNAVAILABLE" } }),
    { times: 1 },
  );
  await visible();
  await warning.waitFor();
  await late.waitFor();
  assert.equal(await button(card, "ערוך").count(), 0);
  await setByPeer("in_progress");
  await reconnect();
  await warning.waitFor({ state: "hidden" });
  await status.waitFor();
  assert.equal(await status.inputValue(), "in_progress");

  stage = "delayed list before local status update";
  await delayedRead(
    visible,
    async () => {
      await status.selectOption("done");
      await tasks.getByText("מצב המשימה עודכן.", { exact: true }).waitFor();
      assert.equal((await stored()).status, "done");
    },
    "cancel",
  );
  await done.first().waitFor();
  assert.equal(await status.inputValue(), "done");
  assert.equal(await warning.count(), 0);

  stage = "late background failure after local deletion";
  tasks.once("dialog", (dialog) => dialog.accept());
  const empty = tasks.getByText(/עדיין אין משימות. אפשר להוסיף משימה/);
  await delayedRead(
    reconnect,
    async () => {
      await button(card, "מחק").click();
      // The empty list appears before readback finishes and releases the write lock.
      await tasks.getByText("המשימה נמחקה.", { exact: true }).waitFor();
      await empty.waitFor();
    },
    "cancel-error",
  );
  await empty.waitFor();
  assert.equal(await warning.count(), 0);
  assert.ok(await button(tasks, "משימה חדשה").isEnabled());
  assert.deepEqual(await peer.rpc("list_workspace_tasks", scope), []);
  stage = "pending empty list must not erase a new task";
  await button(tasks, "משימה חדשה").click();
  await title.fill(taskTitle);
  await delayedRead(
    reconnect,
    async () => {
      await button(tasks, "שמור משימה").click();
      await tasks.getByText("המשימה נשמרה.", { exact: true }).waitFor();
    },
    "cancel",
  );
  await status.waitFor();
  assert.equal(await status.inputValue(), "todo");
  assert.equal((await stored()).title, taskTitle);
  assert.equal(await warning.count(), 0);
  console.log(
    "PASS shared task, dashboard, overdue notifications, focused draft, version, read failure, reconnect and stale responses",
    mobile ? "WebKit" : "Chromium",
  );
} catch (error) {
  throw Error("Local task sync failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
