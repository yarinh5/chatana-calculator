// node tests/local-notification-state.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, cleanupAccounts, chromium, webkit, service } =
  localAuthFixture(false);
const useWebKit = process.argv.includes("--webkit");
const browser = await (useWebKit ? webkit : chromium).launch();
const button = (p, name) => p.getByRole("button", { name, exact: true });
const byText = (p, name) => p.getByText(name, { exact: true });
const tasks = (p) => p.getByRole("checkbox", { name: "משימות", exact: true });
const stateApi = API_URL + "/rest/v1/notification_read_state";
const prefApi = API_URL + "/rest/v1/notification_preferences";
const first = "לסגור שעות צילום";
const second = "בדיקת חוזה";
const row = (p, title) => p.getByRole("listitem").filter({ has: byText(p, title) });
let stage = "setup";

async function login(actor, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(10000);
  await context.route("**/*", (r) =>
    [app, API_URL].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
  );
  await context.clock.install();
  const page = await context.newPage();
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(actor.email);
  await page.locator("input[type=password]").fill(actor.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  return page;
}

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
  async function create(title) {
    const id = randomUUID();
    await owner.rpc("save_workspace_task", {
      ...scope,
      _task_id: id,
      _expected_version: null,
      _title: title,
      _due_date: "2020-08-21",
      _priority: "high",
      _status: "todo",
      _category: "צילום",
      _template_key: null,
      _assignee_user_id: null,
      _vendor_id: null,
      _payment_id: null,
    });
    return "task:" + id + ":2020-08-21";
  }
  const firstId = await create(first);
  const secondId = await create(second);
  const marks = async (actor) =>
    checked(
      await actor.client
        .from("notification_read_state")
        .select("notice_id")
        .eq("event_id", event_id),
      "get marks",
    )
      .map((r) => r.notice_id)
      .sort();
  const preferences = async (actor) =>
    checked(
      await actor.client
        .from("notification_preferences")
        .select("category,enabled")
        .eq("event_id", event_id),
      "get preferences",
    );

  stage = "same account signed in on phone and desktop";
  const dashboard = await login(owner, false);
  const panel = dashboard.getByRole("region", { name: "התראות באירוע" });
  await byText(panel, first).waitFor();
  await byText(panel, second).waitFor();
  const desk = await dashboard.context().newPage();
  await desk.goto(app + "/notifications");
  await byText(desk, "2 התראות שלא נקראו").waitFor();
  const phone = await login(owner, true);
  await phone.goto(app + "/notifications");
  await byText(phone, "2 התראות שלא נקראו").waitFor();

  const disabledCategory = (p) => byText(p, "כל ההתראות הזמינות כבויות בהעדפות החשבון.");
  const waitForSignal = async (signal) =>
    assert.equal(await Promise.race([signal.promise, phone.waitForTimeout(7000)]), true);
  stage = "preferences held on a cold visit with previously hidden overdue tasks";
  await tasks(phone).click();
  await disabledCategory(phone).waitFor();
  assert.deepEqual(await preferences(owner), [{ category: "task", enabled: false }]);
  assert.deepEqual(await preferences(peer), []);
  const cold = await dashboard.context().newPage();
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await cold.route(
    prefApi + "?*",
    async (route) => {
      const response = await route.fetch();
      held.resolve(response.ok());
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    const tasksAvailable = cold.waitForResponse(
      (r) => r.url().includes("/rpc/list_workspace_tasks") && r.ok(),
    );
    await cold.goto(app + "/notifications");
    await tasksAvailable;
    await waitForSignal(held);
    await cold.getByRole("heading", { name: "מרכז התראות" }).waitFor();
    await cold.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await cold
      .getByRole("status")
      .filter({ hasText: /טוענים את העדפות/ })
      .waitFor();
    assert.equal(await tasks(cold).count(), 0);
    assert.equal(await byText(cold, first).count(), 0);
  } finally {
    release.resolve();
  }
  await disabledCategory(cold).waitFor();
  assert.ok(!(await tasks(cold).isChecked()));
  await cold.close();
  await tasks(phone).click();
  await byText(phone, "2 התראות שלא נקראו").waitFor();
  stage = "mark one read on phone";
  await button(row(phone, first), "סמן כנקרא").click();
  await button(row(phone, first), "סמן כלא נקרא").waitFor();
  assert.deepEqual(await marks(owner), [firstId]);
  assert.deepEqual(await marks(peer), []);
  const tick = (p) => p.clock.fastForward(61000);
  stage = "desktop should receive phone mark without navigation";
  let reads = 0;
  desk.on("request", (r) => {
    if (r.method() === "GET" && r.url().startsWith(stateApi)) reads++;
  });
  const dashboardRead = dashboard.waitForResponse(
    (r) => r.request().method() === "GET" && r.url().startsWith(stateApi) && r.ok(),
  );
  await tick(desk);
  const loaded = await dashboardRead;
  assert.deepEqual(
    (await loaded.json()).map((r) => r.notice_id),
    [firstId],
  );
  await byText(desk, "התראה אחת שלא נקראה").waitFor();
  await button(row(desk, first), "סמן כלא נקרא").waitFor();
  stage = "dashboard settles with only the pending notification";
  await byText(panel, first).waitFor({ state: "hidden" });
  await byText(panel, second).waitFor();
  assert.equal(reads, 1);
  assert.equal(await byText(panel, first).count(), 0);
  stage = "desktop marks unread, phone fetches without navigation";
  await button(row(desk, first), "סמן כלא נקרא").click();
  await byText(desk, "2 התראות שלא נקראו").waitFor();
  assert.deepEqual(await marks(owner), []);
  await tick(phone);
  await button(row(phone, first), "סמן כנקרא").waitFor();
  await byText(phone, "2 התראות שלא נקראו").waitFor();

  stage = "one bulk write despite a double click, tick and lost acknowledgement";
  const markAll = (p) => button(p, "סמן הכל כנקרא");
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let writes = 0;
  const lostReply = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    writes++;
    const response = await route.fetch();
    started.resolve(response.ok());
    await resume.promise;
    return route.abort("failed");
  };
  await desk.route(stateApi + "?*", lostReply);
  const before = reads;
  try {
    await markAll(desk).evaluate((el) => {
      el.click();
      el.click();
    });
    await waitForSignal(started);
    assert.ok(await markAll(desk).isDisabled());
    await tick(desk);
    await byText(desk, "2 התראות שלא נקראו").waitFor();
    assert.equal(writes, 1);
    assert.equal(reads, before);
  } finally {
    resume.resolve();
  }
  await byText(desk, "0 התראות שלא נקראו").waitFor();
  await desk.unroute(stateApi + "?*", lostReply);
  assert.equal(reads, before + 1);
  assert.deepEqual(await marks(owner), [firstId, secondId].sort());
  assert.deepEqual(await marks(peer), []);
  await tick(phone);
  await byText(phone, "0 התראות שלא נקראו").waitFor();
  await button(row(phone, first), "סמן כלא נקרא").click();
  await byText(phone, "התראה אחת שלא נקראה").waitFor();
  await tasks(phone).click();
  await disabledCategory(phone).waitFor();
  await tick(desk);
  await disabledCategory(desk).waitFor();
  await byText(panel, "אין התראות חדשות בקטגוריות שבחרתם.").waitFor();
  assert.ok(!(await tasks(desk).isChecked()));
  assert.deepEqual(await preferences(peer), []);
  assert.deepEqual(await marks(owner), [secondId]);
  await dashboard.close();

  stage = "failed preference refresh keeps disabled category and blocks writes";
  const reject = (route) => route.fulfill({ status: 403, json: { message: "QA_UNAVAILABLE" } });
  await desk.route(prefApi + "?*", reject);
  await tick(desk);
  const warning = desk.getByRole("alert").filter({ hasText: /מהטעינה האחרונה/ });
  await warning.waitFor({ timeout: 16000 });
  assert.ok(await tasks(desk).isDisabled());
  assert.ok(!(await tasks(desk).isChecked()));
  assert.equal(await byText(desk, second).count(), 0);
  await tasks(phone).click();
  await byText(phone, "התראה אחת שלא נקראה").waitFor();
  await desk.unroute(prefApi + "?*", reject);
  await button(warning, "נסו שוב").click();
  await warning.waitFor({ state: "hidden" });
  await byText(desk, "התראה אחת שלא נקראה").waitFor();
  await button(row(desk, second), "סמן כלא נקרא").waitFor();
  assert.ok(await tasks(desk).isChecked());

  stage = "cold state failure does not invent account preferences";
  await desk.route(stateApi + "?*", reject);
  await desk.reload();
  const firstLoadError = desk.getByRole("alert").filter({ hasText: /לא הצלחנו לטעון את העדפות/ });
  await firstLoadError.waitFor({ timeout: 17000 });
  assert.equal(await tasks(desk).count(), 0);
  assert.equal(await byText(desk, first).count(), 0);
  await desk.unroute(stateApi + "?*", reject);
  await button(firstLoadError, "נסו שוב").click();
  await byText(desk, "התראה אחת שלא נקראה").waitFor();
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= 390));
  assert.deepEqual(await marks(peer), []);
  assert.deepEqual(await preferences(peer), []);
  if (!useWebKit) {
    stage = "more than 200 read markers, first batch succeeds, next batch rejected";
    await button(row(desk, second), "סמן כלא נקרא").click();
    await byText(desk, "2 התראות שלא נקראו").waitFor();
    const extra = Array.from({ length: 200 }, (_, n) => ({
      id: randomUUID(),
      event_id,
      title: "תיאום " + n,
      due_date: "2020-08-21",
    }));
    checked(await service.from("workspace_tasks").insert(extra), "seed local overdue tasks");
    const expected = [
      firstId,
      secondId,
      ...extra.map((r) => "task:" + r.id + ":" + r.due_date),
    ].sort();
    await tick(desk);
    await byText(desk, "202 התראות שלא נקראו").waitFor();
    const batchSizes = [];
    await desk.route(stateApi + "?*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      batchSizes.push(route.request().postDataJSON().length);
      if (batchSizes.length === 2) return reject(route);
      return route.continue();
    });
    await markAll(desk).click();
    const refused = desk.getByRole("alert").filter({ hasText: /לא הצלחנו לאמת את סימון/ });
    await refused.waitFor();
    assert.deepEqual(batchSizes, [200, 2]);
    assert.equal((await marks(owner)).length, 200);
    await byText(desk, "2 התראות שלא נקראו").waitFor();
    await desk.getByRole("checkbox", { name: "הצג גם נקראו" }).uncheck();
    assert.equal(await desk.getByRole("heading", { name: "משימה באיחור" }).count(), 2);
    stage = "retry unread notices and verify every saved marker";
    await markAll(desk).click();
    await byText(desk, "0 התראות שלא נקראו").waitFor();
    assert.equal(await refused.count(), 0);
    assert.deepEqual(await marks(owner), expected);
    assert.deepEqual(await marks(peer), []);
    console.log("PASS recovered partial bulk write", batchSizes);
  }
  console.log(
    "PASS account preferences and read/unread sync, delayed initial load, lost acknowledgement, bulk save, cached state, error recovery and peer isolation",
    useWebKit ? "WebKit" : "Chromium",
  );
} catch (error) {
  throw Error("Local notification state failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
