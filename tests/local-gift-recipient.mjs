// node tests/local-gift-recipient.mjs <isolated QA directory> [Playwright root] [--realtime] [--webkit]
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "create local owner";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const families = Array.from({ length: 1003 }, (_, i) => ({
    id: randomUUID(),
    event_id,
    full_name: "משפחת השקד " + (i + 1),
    group_size: 2,
    side: "משותף",
    phone: null,
  })).sort((a, b) => a.id.localeCompare(b.id));
  const first = families[0],
    last = families.at(-1);
  Object.assign(first, { full_name: "משפחת הרקפת", side: "חתן", phone: "+972501001142" });
  Object.assign(last, { full_name: "משפחת הרקפת", side: "כלה", phone: "+972501004272" });
  checked(await owner.client.from("guests").insert(families), "create 1003 groups");
  const member = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: last.id, full_name: "שקמה אורן" })
      .select("id")
      .single(),
    "create member",
  );
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket("**/*", (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  stage = "login";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  const details = page.getByRole("region", { name: "מתנות מפורטות", exact: true });
  const form = details.getByRole("group", { name: "עריכת מתנה" });
  const amount = form.getByLabel("סכום", { exact: true });
  const writes = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().startsWith(API_URL + "/rest/v1/rpc/save_guest_gift")
    )
      writes.push(request.postDataJSON());
  });
  stage = "opening a new gift must not choose an arbitrary group";
  await button(details, "הוסף מתנה").click();
  const save = button(form, "שמור מתנה");
  const group = form.getByRole("combobox", { name: "קבוצת הזמנה", exact: true });
  const person = form.getByRole("combobox", { name: /משתתף/ });
  const search = form.getByRole("searchbox", { name: "חיפוש קבוצה למתנה" });
  await amount.fill("375.45");
  assert.equal(await group.inputValue(), "");
  assert.ok(await save.isDisabled());
  const options = group.locator("option");
  assert.equal(await options.count(), 51);
  await button(form, "הצג עוד קבוצות").click();
  assert.equal(await options.count(), 101);
  stage = "duplicate names on different sides with masked phone suffix";
  await search.fill("הרקפת");
  assert.equal(await options.count(), 3);
  const labels = await options.allTextContents();
  assert.ok(labels.some((text) => text.includes("חתן") && text.includes("1142")));
  assert.ok(labels.some((text) => text.includes("כלה") && text.includes("4272")));
  assert.ok(!labels.join(" ").includes("97250100"));
  await group.selectOption(first.id);
  assert.ok(await save.isEnabled());
  stage = "replacing the search resets the previous recipient, not the amount";
  await search.fill("אין משפחה כזאת");
  assert.equal(await group.inputValue(), "");
  assert.ok(await save.isDisabled());
  await form.getByText(/לא נמצאו קבוצות/).waitFor();
  await search.fill("050-100-4272");
  assert.equal(await options.count(), 2);
  assert.equal(await options.nth(1).getAttribute("value"), last.id);
  assert.ok(await save.isDisabled(), "a single search result is not an explicit choice");
  await group.selectOption(last.id);
  await person.selectOption(member.id);
  await search.fill("שקמה");
  assert.equal(await person.inputValue(), "");
  assert.ok(await save.isDisabled());
  assert.equal(await options.count(), 2);
  await group.selectOption(last.id);
  await person.selectOption(member.id);
  assert.equal(await amount.inputValue(), "375.45");
  assert.equal(writes.length, 0);
  for (const el of [form, details])
    assert.ok(
      await el.evaluate(
        (node) =>
          getComputedStyle(node).direction === "rtl" &&
          node.scrollWidth <= node.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
      "RTL overflow",
    );
  stage = "save to a named member beyond the first thousand groups";
  await save.click();
  await details.getByText("המתנה נשמרה.", { exact: true }).waitFor();
  assert.equal(writes.length, 1);
  assert.ok(writes[0]._guest_id === last.id && writes[0]._member_id === member.id);
  const verify = async (total) => {
    const rows = await owner.rpc("list_guest_gifts", scope);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].guest_id === last.id && rows[0].member_id === member.id);
    assert.equal(rows[0].amount, total);
    const groups = checked(
      await owner.client.from("guests").select("id,gift_amount").in("id", [first.id, last.id]),
      "verify group totals",
    );
    assert.equal(groups.find((r) => r.id === last.id).gift_amount, total);
    assert.equal(Number(groups.find((r) => r.id === first.id).gift_amount), 0);
  };
  await verify(375.45);
  stage = "recipient remains locked and identifiable on edit";
  await page.reload();
  const item = details.getByRole("listitem").filter({ hasText: "שקמה אורן" });
  await item.getByText(/4272/).first().waitFor();
  await button(item, "ערוך").click();
  assert.ok(await group.isDisabled());
  assert.equal(await group.inputValue(), last.id);
  assert.equal(await person.inputValue(), member.id);
  await amount.fill("400.05");
  await save.click();
  await details.getByText("המתנה נשמרה.", { exact: true }).waitFor();
  assert.equal(writes.length, 2);
  await verify(400.05);
  await context.close();
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "1003 groups, explicit gift selection, duplicate names, phone, member, reload, locked edit and group balance",
  );
} catch (error) {
  throw Error(
    "Local gift recipient failed at " +
      stage +
      " (" +
      error.name +
      " " +
      (error.stack?.match(/local-gift-recipient\.mjs:\d+/)?.[0] ?? "") +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
