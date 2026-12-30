// With tests/local-browser-qa.mjs running on the same isolated stack:
// node tests/local-vendor-access.mjs <qa-dir> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, chromium, webkit, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const business = "צילום פרטי";
const note = "הערה פרטית של הספק";
const linked = "צילום אירוע מיוחד";
try {
  const owner = await account();
  const member = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const { id: vendor_id } = checked(
    await owner.client
      .from("vendors")
      .insert({ event_id, business_name: business, category: "צילום", notes: note })
      .select("id")
      .single(),
    "vendor",
  );
  checked(
    await owner.client
      .from("expenses")
      .insert({ event_id, vendor_id, category: "צילום", name: linked, price: 1000 })
      .select("id")
      .single(),
    "expense",
  );
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: member.email,
    _role: "editor",
  });
  const [{ member_id }] = await member.rpc("accept_event_invitation", { _token: invite.token });
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1320, height: 850 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
  });
  await page.routeWebSocket(
    (url) => ![app, API_URL].includes(url.origin.replace(/^ws/, "http")),
    (ws) => ws.close(),
  );
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const denied = page.getByText("אין לך הרשאה לצפייה בספקים באירוע הזה", { exact: true });
  const readOnly = page.getByText(/לתפקיד הנוכחי אין הרשאת עריכת ספקים/);
  let expenseReads = 0;
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.endsWith("/rest/v1/expenses") && url.searchParams.has("vendor_id"))
      expenseReads++;
  });
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(member.email);
  await page.locator('input[type="password"]').fill(member.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.getByLabel("בחירת Workspace").selectOption(event_id);
  await page.waitForFunction(
    ([key, id]) => localStorage.getItem(key) === id,
    ["wb-active-workspace:" + member.id, event_id],
  );
  await page.goto(app + "/vendors");
  const refreshAccess = async (role) => {
    if (role)
      assert.equal(
        await owner.rpc("update_event_member_role", { _member_id: member_id, _role: role }),
        true,
      );
    const next = page.waitForResponse(
      (res) =>
        res.url().endsWith("/rpc/list_my_workspace_access") &&
        res.request().method() === "POST" &&
        res.ok(),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const rows = await (await next).json();
    assert.ok(rows.some((r) => r.event_id === event_id));
  };
  await button("צפייה").click();
  await dialog.getByText(note).waitFor();
  await dialog.getByText(linked, { exact: false }).waitFor();
  await refreshAccess("guest_manager");
  await denied.waitFor();
  assert.equal(await dialog.count(), 0, "Losing vendor access must also remove the open details");
  assert.equal(await page.getByText(note).count(), 0);
  assert.equal(await page.getByText(linked, { exact: false }).count(), 0);
  const previousReads = expenseReads;
  await refreshAccess("event_manager");
  await button("צפייה").click();
  await dialog.getByText(note).waitFor();
  await dialog.getByText(/אין הרשאת צפייה בהוצאות/).waitFor();
  assert.equal(expenseReads, previousReads);
  await button("סגירה").click();
  await dialog.waitFor({ state: "detached" });
  for (const action of ["עריכה", "מחיקה", "ספק חדש"]) {
    await button(action).click();
    const active = action === "מחיקה" ? button("מחק ספק") : dialog;
    await active.waitFor();
    if (action === "עריכה") {
      const input = dialog.getByRole("textbox").first();
      await input.fill("טיוטה מקומית");
      await refreshAccess();
      assert.equal(await input.inputValue(), "טיוטה מקומית");
    }
    await refreshAccess("viewer");
    await readOnly.waitFor();
    await active.waitFor({ state: "detached", timeout: 1700 });
    await refreshAccess("editor");
    await readOnly.waitFor({ state: "detached" });
    assert.equal(await active.count(), 0, "A previous operation must not reopen on promotion");
  }
  await button("צפייה").click();
  await dialog.getByText(linked, { exact: false }).waitFor();
  await refreshAccess("event_manager");
  await dialog.getByText(/אין הרשאת צפייה בהוצאות/).waitFor();
  assert.equal(await dialog.getByText(linked, { exact: false }).count(), 0);
  const saved = checked(
    await owner.client.from("vendors").select("business_name").eq("event_id", event_id),
    "verify vendors",
  );
  assert.deepEqual(saved, [{ business_name: business }]);
  console.log(
    "PASS: vendor details, linked expenses, edit, delete, create and unchanged-role draft across in-place role changes",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
