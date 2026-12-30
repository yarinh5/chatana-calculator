// Run against the disposable wedding-os-qa-sync stack including admin-actions and _shared.
// node tests/local-admin-view.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the isolated sync stack");
const { app, API_URL, account, checked, cleanupAccounts, service, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" });
let admin;
let stage = "seed";

async function seed(user, name, size, amount, second = false) {
  // Place the second wedding before ordinary UUIDs in the access list.
  const id = second
    ? "00000000-0000-4000-8000-" + randomUUID().slice(-12)
    : (await user.rpc("list_my_workspace_access"))[0].event_id;
  const event = { event_id: id };
  if (second) {
    checked(
      await service.from("events").insert({ id, owner_id: user.id, event_name: name }),
      "new wedding",
    );
    checked(await service.from("guest_settings").insert(event), "new settings");
    checked(await service.from("subscriptions").insert(event), "new plan");
  } else {
    checked(
      await user.client
        .from("events")
        .update({ event_name: name })
        .eq("id", id)
        .select("id")
        .single(),
      "wedding",
    );
  }
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", id)
      .select("event_id")
      .single(),
    "premium",
  );
  const guest = "משפחת " + name;
  const [{ id: guestId }] = await user.rpc("create_workspace_guest", {
    _event_id: id,
    _full_name: guest,
    _group_size: size,
  });
  const member = "נועם " + name;
  checked(
    await user.client.from("guest_members").insert({ guest_id: guestId, full_name: member }),
    "member",
  );
  await user.rpc("save_guest_gift", {
    _event_id: id,
    _guest_id: guestId,
    _gift_id: randomUUID(),
    _member_id: null,
    _expected_version: null,
    _payment_method: "Bit",
    _amount: amount,
    _received_on: "2026-12-01",
    _deposit_status: "not_applicable",
    _check_due_on: null,
    _deposited_on: null,
    _notes: null,
  });
  await user.rpc("update_workspace_guest_attendance", {
    _guest_id: guestId,
    _arrived: true,
    _arrived_count: size - 1,
  });
  return { id, name, guest, member, size, amount };
}

try {
  const owner = await account();
  admin = await account();
  const first = await seed(owner, "אורן", 3, 110.55);
  const second = await seed(owner, "רימון", 7, 275.23, true);
  const own = await seed(admin, "שקד", 5, 330.78);
  checked(
    await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }),
    "local admin",
  );

  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(12000);
  const requests = new Set();
  let viewing = false;
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (![app, API_URL].includes(url.origin)) return route.abort();
    if (
      viewing &&
      url.pathname.startsWith("/rest/v1/") &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method())
    ) {
      requests.add(url.pathname.slice("/rest/v1/".length));
    }
    return route.continue();
  });
  const section = (name) =>
    page.locator('a[href^="/admin?"][href$="section=' + name + '"]').filter({ visible: true });
  const inspect = async (item) => {
    stage = "explicit preview " + item.name;
    await page
      .locator('a[href="/admin?view=' + owner.id + "&event=" + item.id + '"]')
      .filter({ visible: true })
      .click();
    await page.getByText("מצב צפייה בלבד — אינך יכול לערוך", { exact: true }).waitFor();
    stage = "expected linked preview for " + item.name;
    await button(page, /חישוב ידני|מסונכרן מרשימת המוזמנים/).waitFor();
    assert.equal(await button(page, /חישוב ידני/).count(), 0);
    const line = page.getByText(
      item.size +
        " מוזמנים ברשימה · " +
        (item.size - 1) +
        " הגיעו בפועל · " +
        item.amount +
        " ₪ מתנות שנרשמו",
    );
    await line.waitFor();
    assert.equal(await button(page, "הוסף הוצאה").count(), 0);
    assert.equal(await button(page, "הוסף הוצאות ממחירון").count(), 0);
    assert.equal(await page.getByRole("slider").first().isDisabled(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stage = "guest details " + item.name;
    await section("guests").click();
    await page.getByText(item.guest, { exact: true }).filter({ visible: true }).first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get("event"), item.id);
    for (const other of [first, second, own].filter((e) => e.id !== item.id)) {
      assert.equal(await page.getByText(other.guest, { exact: true }).count(), 0);
    }
    assert.equal(
      await button(page, /מצב יום החתונה|הוספת מוזמן|הוספת קבוצה|ייבוא אנשי קשר/).count(),
      0,
    );
    await button(page, mobile ? "פרטים" : "פרטי קבוצה")
      .first()
      .click();
    const dialog = page.getByRole("dialog", { name: "פרטי קבוצה" });
    await dialog.waitFor();
    await dialog.locator("input").filter({ visible: true }).first().waitFor();
    assert.ok(
      (await dialog.locator("input").evaluateAll((inputs) => inputs.map((e) => e.value))).includes(
        item.member,
      ),
    );
    assert.equal(await dialog.locator("input:enabled,select:enabled,textarea:enabled").count(), 0);
    assert.equal(await button(dialog, /הוסף משתתף|שמור משתתף|מחק/).count(), 0);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await section("budget").click();
    await line.waitFor();
    assert.equal(new URL(page.url()).searchParams.get("event"), item.id);
  };

  stage = "local admin login";
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(admin.email);
  await page.locator("input[type=password]").fill(admin.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/admin");
  await page.getByText(owner.email, { exact: true }).filter({ visible: true }).waitFor();
  stage = "an admin with a wedding has their own wedding selected by default";
  const picker = page.getByLabel("בחירת Workspace");
  assert.ok((await picker.inputValue()) === own.id);
  await page.goto(app + "/guests");
  stage = "opening reception for the selected personal event";
  await button(page, "מצב יום החתונה").click();
  await button(page, "הגעה חלקית / מתנה").waitFor();
  await page.goto(app + "/admin");
  viewing = true;
  await inspect(second);
  console.log("PASS second event totals, party, member and read-only controls");
  stage = "temporary manual forecast in preview";
  await button(page, /מסונכרן מרשימת המוזמנים/).click();
  await button(page, /חישוב ידני/).waitFor();
  await page.getByRole("link", { name: "חזרה לניהול" }).click();
  await inspect(first);
  stage = "mismatched owner and event";
  await page.goto(app + "/admin?view=" + owner.id + "&event=" + own.id);
  await page.getByText(/האירוע המבוקש אינו משויך/).waitFor();
  assert.equal(await page.getByText(/מוזמנים ברשימה/).count(), 0);
  assert.ok(
    [...requests].every((path) => path.startsWith("rpc/list_") || path.startsWith("rpc/get_")),
  );
  viewing = false;
  stage = "own budget still linked";
  await page.goto(app + "/dashboard");
  assert.ok((await picker.inputValue()) === own.id);
  await page.getByText("5 מוזמנים ברשימה · 4 הגיעו בפועל · 330.78 ₪ מתנות שנרשמו").waitFor();
  stage = "own reception still active";
  await page.goto(app + "/guests");
  await button(page, "הגעה חלקית / מתנה").waitFor();
  stage =
    "an explicit switch overrides the default, without moving reception mode to another event";
  await picker.selectOption(second.id);
  await button(page, "מצב יום החתונה").waitFor();
  await page.getByText(second.guest, { exact: true }).filter({ visible: true }).first().waitFor();
  await page.reload();
  await button(page, "מצב יום החתונה").waitFor();
  assert.ok((await picker.inputValue()) === second.id);
  await picker.selectOption(own.id);
  await button(page, "הגעה חלקית / מתנה").waitFor();
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "admin preview, two weddings, read-only details, mismatched owner, personal preferences",
  );
} catch (error) {
  throw Error("Admin preview failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "remove local admin role",
      );
  } finally {
    await cleanupAccounts();
  }
}
