// node tests/local-public-rsvp-timeout.mjs <local QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const rpc = API_URL + "/rest/v1/rpc/";
const read = rpc + "get_public_rsvp";
const write = rpc + "submit_public_rsvp_if_current";
let stage;

async function exercise(owner, event, scenario, mobile) {
  stage = "create local invitation";
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת לוי",
    _group_size: 4,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: id });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const release = Promise.withResolvers();
  let writes = 0;
  let checks = 0;
  let initial = scenario === "initial";
  try {
    await context.clock.install();
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:8097\/)/, (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const { href, origin } = new URL(route.request().url());
      if (origin === app) return route.continue();
      if (href !== read && href !== write) return route.abort();
      if (route.request().method() !== "POST") return route.continue();
      if (href === write) {
        if (++writes > 1) return route.abort();
        if (scenario === "before") {
          await release.promise;
          return route.abort();
        }
        if (scenario === "refresh") return route.continue();
      } else if (!initial) {
        if (!writes || ++checks > 1 || !["verify", "refresh"].includes(scenario)) {
          return route.continue();
        }
      }
      // Let the database finish, but keep the browser waiting for the response.
      const response = await route.fetch({ maxRedirects: 0 });
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const request = (url) => page.waitForRequest((r) => r.url() === url && r.method() === "POST");
    const advance = () => page.clock.fastForward(20_000);
    stage = "open";
    await Promise.all([request(read), page.goto(app + "/rsvp/" + token)]);
    if (initial) {
      stage = "retry after stalled load";
      await page.getByText("טוען את ההזמנה").waitFor();
      await advance();
      await button("נסה שוב").waitFor({ timeout: 2500 });
      initial = false;
      await button("נסה שוב").click();
      await button("חלקית").waitFor();
      assert.equal(writes, 0);
      return;
    }

    stage = "enter partial response";
    await button("חלקית").click();
    await page.getByRole("spinbutton").fill("2");
    const note = page.getByRole("textbox", { name: "הערה למארחים" });
    const save = button("שמירת אישור הגעה");
    const saved = page.getByText(/^נשמר: אישרו חלקית .*2 מגיעים/);
    await note.fill("נגיע יחד");
    const followup = request(read).then(
      () => true,
      () => false,
    );
    await Promise.all([request(write), save.click()]);
    assert.ok(await save.isDisabled());
    stage = "independent confirmation before the browser receives the response";
    const until = Date.now() + 4000;
    let row;
    do {
      row = (await owner.rpc("list_workspace_rsvps", event)).find((r) => r.guest_id === id);
      if (scenario === "before" || row.confirmed_count === 2) break;
      await page.waitForTimeout(30);
    } while (Date.now() < until);
    assert.equal(row.confirmed_count, scenario === "before" ? null : 2);
    assert.equal(row.note, scenario === "before" ? null : "נגיע יחד");
    assert.equal(await saved.count(), 0);

    stage = "check server after missing acknowledgement";
    if (scenario !== "refresh") await advance();
    assert.ok(await followup, "Expected a fresh read from the server");
    if (scenario === "verify" || scenario === "refresh") await advance();
    if (scenario === "verify") {
      stage = "read-only recovery";
      const verify = button("בדיקת השמירה");
      await verify.waitFor();
      assert.equal(await saved.count(), 0);
      assert.ok(await note.isDisabled());
      await verify.click();
    }
    stage = "recover form without a second write";
    if (scenario === "before") {
      await page
        .getByText(/^לא זיהינו שינוי בתשובה השמורה/)
        .first()
        .waitFor();
      assert.equal(await saved.count(), 0);
    } else {
      await saved.waitFor();
    }
    assert.ok(await save.isEnabled());
    assert.equal(await note.inputValue(), "נגיע יחד");
    assert.equal(checks, scenario === "verify" ? 2 : 1);
    assert.equal(writes, 1);
  } finally {
    release.resolve();
    await context.close();
  }
}

const failures = [];
try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  for (const [scenario, mobile] of [
    ["initial", true],
    ["committed", false],
    ["before", true],
    ["verify", true],
    ["refresh", false],
  ]) {
    const label = scenario + (mobile ? " mobile" : " desktop");
    try {
      await exercise(owner, { _event_id: event_id }, scenario, mobile);
      console.log("PASS public RSVP stalled response", label);
    } catch (error) {
      // Never log the invitation URL or raw request data.
      failures.push(label + " at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
if (failures.length) throw Error(failures.join(", "));
