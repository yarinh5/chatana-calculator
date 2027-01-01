// node tests/local-guest-member-recovery.mjs <local QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { stall } from "./local-request-stall.mjs";

const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const memberPath = API_URL + "/rest/v1/guest_members";
const list = API_URL + "/rest/v1/rpc/list_workspace_guest_members*";
let stage = "Trial group";
try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [group] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת הדר",
    _group_size: 4,
  });
  const members = async () =>
    (await owner.rpc("list_workspace_guest_members", scope)).filter((m) => m.guest_id === group.id);
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.clock.install();
  stage = "sign in";
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/guests");
  await button(page, mobile ? "פרטים" : "פרטי קבוצה").click();
  const dialog = page.getByRole("dialog", { name: "פרטי קבוצה" });
  const names = dialog.getByLabel("שם משתתף", { exact: true });
  const add = button(dialog, "הוסף משתתף");
  const posts = [];
  const isInsert = (r) => r.method() === "POST" && r.url().split("?")[0] === memberPath;
  page.on("request", (r) => {
    if (isInsert(r)) posts.push(r.postDataJSON().id);
  });
  let acknowledged = 0;
  const drop = async (route) => {
    // Do not surface Playwright request logs, even during cleanup of a failed test.
    const reply = await route.fetch().catch(() => null);
    if (reply?.ok()) acknowledged++;
    await route.abort().catch(() => {});
  };
  const twice = () =>
    add.evaluate((button) => {
      button.click();
      button.click();
    });
  const count = (n) => dialog.getByText(n + " מתוך 4 משתתפים פורטו").waitFor();
  await count(0);
  stage = "one committed insert with no response";
  await names.last().fill("ניצן הדר");
  // Observe the first interactive render, before a later effect could hide a duplicate.
  const firstFormReady = dialog.evaluate(
    (root) =>
      new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          const fields = [...root.querySelectorAll("label")]
            .filter((el) => el.textContent.trim() === "שם משתתף")
            .map((el) => el.querySelector("input"));
          if (fields.length !== 2 || fields[1].disabled) return;
          observer.disconnect();
          resolve(fields[1].value === "");
        });
        observer.observe(root, { childList: true, subtree: true, attributes: true });
      }),
  );
  await page.route(memberPath + "*", drop, { times: 1 });
  await add.click();
  await count(1);
  assert.equal(acknowledged, 1);
  const [first] = await members();
  assert.equal(first.full_name, "ניצן הדר");
  assert.equal(posts.length, 1);
  assert.equal(await names.first().inputValue(), first.full_name);
  stage = "committed participant must not remain in the new participant form";
  assert.equal(await Promise.race([firstFormReady, page.waitForTimeout(2500)]), true);
  assert.equal(await names.last().inputValue(), "");
  assert.equal(posts[0], first.id);
  console.log("PASS lost insert reply verified once by ID, no duplicate invitation member");
  stage = "timeout before insert, sibling edit preserved";
  await names.first().fill("טיוטה מקומית");
  await names.last().fill("חן הדר");
  await stall(page, memberPath + "*", twice);
  await dialog.getByRole("button", { name: "הוסף משתתף", exact: true, disabled: false }).waitFor();
  assert.equal((await members()).length, 1);
  assert.equal(await names.first().inputValue(), "טיוטה מקומית");
  assert.equal(await names.last().inputValue(), "חן הדר");
  assert.equal(posts.length, 2);
  await add.click();
  await count(2);
  assert.equal(posts.length, 3);
  assert.equal(posts[1], posts[2]);
  assert.notEqual(posts[0], posts[1]);
  const current = await members();
  assert.equal(current.filter((m) => m.full_name === "חן הדר" && m.id === posts[1]).length, 1);
  assert.equal(await names.first().inputValue(), "טיוטה מקומית");
  console.log("PASS timeout retains drafts and manual retry uses one stable ID");
  stage = "lost reply and unavailable member list";
  await names.last().fill("גיל הדר");
  await page.route(memberPath + "*", drop, { times: 1 });
  await stall(page, list, () => add.click());
  const retry = button(dialog, "נסה שוב");
  await retry.waitFor();
  assert.equal(acknowledged, 2);
  assert.equal((await members()).length, 3);
  assert.equal(await add.count(), 0);
  await retry.click();
  await count(3);
  assert.equal(posts.length, 4);
  assert.equal(await names.last().inputValue(), "");
  assert.equal(await names.first().inputValue(), "טיוטה מקומית");
  assert.equal(
    (await members()).filter((m) => m.id === posts[3] && m.full_name === "גיל הדר").length,
    1,
  );
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  console.log(
    "PASS member reload after an interrupted verification only reads, keeps the second draft",
  );
  stage = "first attempt arrives after a negative read-back";
  await names.last().fill("רון הדר");
  await stall(page, memberPath + "*", () => add.click());
  await dialog.getByRole("button", { name: "הוסף משתתף", exact: true, disabled: false }).waitFor();
  assert.equal((await members()).length, 3);
  const original = posts[4];
  assert.ok(original);
  const { error } = await owner.client.from("guest_members").insert({
    id: original,
    guest_id: group.id,
    full_name: "רון הדר",
    position: 4,
  });
  assert.ok(!error);
  await names.last().fill("רוני הדר");
  await add.click();
  await count(4);
  assert.equal(posts[5], original);
  assert.equal((await members()).find((m) => m.id === original).full_name, "רון הדר");
  stage = "newer draft kept until the user reviews the late commit";
  const reload = button(dialog, "טעינת פרטי המשתתף העדכניים");
  await reload.waitFor();
  assert.equal(await names.nth(3).inputValue(), "רוני הדר");
  await reload.click();
  assert.equal(await names.nth(3).inputValue(), "רון הדר");
  assert.equal(await names.first().inputValue(), "טיוטה מקומית");
  assert.equal((await members()).length, 4);
  console.log("PASS delayed original insert cannot discard a revised name or duplicate the member");
} catch (error) {
  throw Error(
    "Member recovery failed during " +
      stage +
      " (" +
      error.name +
      ", line " +
      error.stack?.match(/local-guest-member-recovery\.mjs:(\d+)/)?.[1] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
