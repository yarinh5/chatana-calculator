// Run with tests/local-browser-qa.mjs on the isolated QA stack.
// node tests/local-gift-export.mjs <qa directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import readExcelFile from "read-excel-file/browser";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, checked, cleanupAccounts, chromium, webkit, service } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const family = "משפחת שקד";
const member = "נעמי שקד";
const split = "Bit (40.55 ₪) · PayBox (20.01 ₪)";
let stage = "Trial owner";

async function setup(owner) {
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: family,
    _side: "כלה",
    _group_size: 2,
    _phone: "0501234567",
    _notes: "private-group-note",
  });
  const [{ id: second }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת אורן",
    _group_size: 1,
  });
  const memberId = checked(
    await owner.client
      .from("guest_members")
      .insert({
        guest_id: id,
        full_name: member,
        dietary_notes: "private-diet",
        accessibility_notes: "private-access",
      })
      .select("id")
      .single(),
    "member",
  ).id;
  for (const [guest, who, method, amount] of [
    [id, memberId, "Bit", 35.5],
    [id, null, "PayBox", 20.01],
    [id, null, "Bit", 5.05],
    [second, null, "PayBox", 190.43],
  ]) {
    await owner.rpc("save_guest_gift", {
      ...event,
      _guest_id: guest,
      _gift_id: randomUUID(),
      _member_id: who,
      _expected_version: null,
      _payment_method: method,
      _amount: amount,
      _received_on: "2026-01-01",
      _deposit_status: "not_applicable",
      _check_due_on: null,
      _deposited_on: null,
      _notes: "private-gift-note",
    });
  }
  const groups = await owner.rpc("list_workspace_guests", event);
  assert.equal(groups.find((g) => g.id === id).payment_method, "לא ידוע");
  assert.equal(groups.find((g) => g.id === second).payment_method, "אפליקציה");
  return event;
}

async function open(user, sharedId) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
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
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(user.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (sharedId) {
    await page.getByLabel("בחירת Workspace").selectOption(sharedId);
    await page.waitForFunction(
      ([key, id]) => localStorage.getItem(key) === id,
      ["wb-active-workspace:" + user.id, sharedId],
    );
  }
  await page.goto(app + "/guests");
  await button(page, "Excel").waitFor();
  return page;
}

async function workbook(page, withGifts) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Excel").click(),
  ]);
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  await download.delete();
  const sheets = await readExcelFile(new Blob([bytes]));
  assert.deepEqual(
    sheets.map((s) => s.sheet),
    ["מוזמנים", "פירוט אישי"],
  );
  const [head, ...rows] = sheets[0].data;
  assert.equal(rows.length, 2);
  assert.equal(sheets[1].data[1][1], member);
  const row = rows.find((r) => r[0] === family);
  const payment = head.indexOf("אמצעי תשלום");
  const amount = head.indexOf("מתנה");
  assert.equal(row[head.indexOf("טלפון")], "0501234567");
  assert.ok(!JSON.stringify(sheets).includes("private-gift-note"));
  if (withGifts) {
    assert.equal(row[amount], 60.56);
    assert.equal(row[payment], split);
    assert.equal(rows.find((r) => r !== row)[payment], "PayBox");
  } else {
    assert.equal(amount, -1);
    assert.equal(payment, -1);
    assert.doesNotMatch(JSON.stringify(sheets), /PayBox|Bit|60\.56|190\.43/);
  }
  return bytes;
}

async function printSheet(page, withGifts) {
  await page.evaluate(() => {
    window.print = () => window.dispatchEvent(new Event("beforeprint"));
  });
  await button(page, "PDF / הדפסה").click();
  await page.emulateMedia({ media: "print" });
  const report = await page.locator(".guest-print-sheet").innerText();
  assert.ok(report.includes(family));
  if (withGifts) {
    assert.ok(report.includes(split));
    assert.match(report, /60\.56/);
  } else assert.doesNotMatch(report, /60\.56|190\.43|PayBox|Bit/);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await page.emulateMedia({ media: null });
}

async function scan(page, bytes) {
  stage = "re-import native Excel without exposing the ledger or personal sheet";
  await button(page, "ייבוא רשימה").click();
  await page.locator('input[type="file"][accept*=".xls,"]').setInputFiles({
    name: "renamed.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: bytes,
  });
  const scanButton = button(page, "סרוק וייבא →");
  await scanButton.waitFor();
  const endpoint = API_URL + "/functions/v1/parse-guest-list*";
  const capture = page.waitForRequest(
    (req) =>
      req.method() === "POST" && req.url().startsWith(API_URL + "/functions/v1/parse-guest-list"),
  );
  await page.route(endpoint, (route) => {
    return route.fulfill({
      json: { guests: [] },
      headers: {
        "access-control-allow-origin": app,
        "access-control-allow-methods": "POST,OPTIONS",
        "access-control-allow-headers": "authorization,apikey,content-type,x-client-info",
      },
    });
  });
  await scanButton.click();
  const text = (await capture).postDataJSON().rawText;
  assert.match(text, /משפחת שקד/);
  assert.match(text, /0501234567/);
  assert.doesNotMatch(text, /מתנה|הגיעו|אמצעי תשלום|PayBox|Bit|190\.43|60\.56|private-|נעמי/);
  await page.getByText("לא זוהו אורחים בטקסט", { exact: true }).first().waitFor();
  assert.equal(await page.getByLabel("או הדבק רשימת שמות:").inputValue(), text);
  await button(page, "ביטול").click();
}

try {
  const owner = await account();
  const event = await setup(owner);
  const page = await open(owner);
  stage = "reconciled gift methods on the workbook";
  await page
    .getByRole("region", { name: "פירוט מתנות שנרשמו" })
    .getByRole("listitem")
    .first()
    .waitFor();
  const bytes = await workbook(page, true);
  stage = "print and quick editor parity";
  await printSheet(page, true);
  assert.equal(await page.getByLabel("סכום מתנה עבור " + family, { exact: true }).count(), 0);
  await page.getByText(split, { exact: true }).filter({ visible: true }).first().waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await scan(page, bytes);
  stage = "failed ledger read cannot export a stale financial snapshot";
  await page.route(API_URL + "/rest/v1/rpc/list_guest_gifts*", (route) =>
    route.fulfill({ status: 503, json: { message: "offline" } }),
  );
  await page.reload();
  await button(page, "רעננו את המתנות").waitFor();
  await workbook(page, false);
  await printSheet(page, false);
  await page.context().close();
  stage = "guest manager cannot export gifts";
  const partner = await account();
  const [{ token }] = await owner.rpc("create_event_invitation", {
    ...event,
    _email: partner.email,
    _role: "guest_manager",
  });
  await partner.rpc("accept_event_invitation", { _token: token });
  const other = await open(partner, event._event_id);
  await workbook(other, false);
  await printSheet(other, false);
  await other.context().close();
  stage = "Premium reception uses the same reconciled family amount without a single-method editor";
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", event._event_id)
      .select("event_id")
      .single(),
    "local Premium",
  );
  const reception = await open(owner);
  await button(reception, "מצב יום החתונה").click();
  const card = reception
    .getByRole("article")
    .filter({ has: reception.getByRole("heading", { name: family, exact: true }) });
  await button(card, "הגעה חלקית / מתנה").click();
  await card.getByText(split, { exact: true }).waitFor();
  assert.equal(await card.getByLabel("סכום מתנה").count(), 0);
  assert.ok((await card.innerText()).includes("60.56"));
  await reception.context().close();
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "gift report, restricted export, failed ledger, private re-import and reception",
  );
} catch (error) {
  throw Error("Guest gift export failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
