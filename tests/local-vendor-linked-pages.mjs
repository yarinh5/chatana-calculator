// With tests/local-browser-qa.mjs running on the isolated 46321 or --realtime 45321 stack:
// node tests/local-vendor-linked-pages.mjs <qa-dir> [Playwright root] [--webkit] [--realtime]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { localCampaignStack } from "./campaign-local-stack.mjs";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const [, , directory, packageRoot] = process.argv.filter(
  (arg) => arg !== "--webkit" && arg !== "--realtime",
);
const sync = process.argv.includes("--realtime");
const stack = sync ? localAuthFixture(false) : localCampaignStack(directory);
const { API_URL, ANON_KEY } = stack;
assert.equal(API_URL, sync ? "http://127.0.0.1:45321" : "http://127.0.0.1:46321");
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const mobile = process.argv.includes("--webkit");
const engine = mobile ? "webkit" : "chromium";
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = stack.service ?? createClient(API_URL, stack.SERVICE_ROLE_KEY, options);
const owner = createClient(API_URL, ANON_KEY, options);
const credentials = {
  email: "qa-vendor-pages-" + randomUUID() + "@example.test",
  password: randomUUID() + randomUUID(),
};
const name = "ספק ראשי";
const button = (root, label) => root.getByRole("button", { name: label, exact: true });
let stage = "create local owner";

function checked({ data, error }) {
  if (error) throw Error("Local fixture failed");
  return data;
}

async function seed() {
  checked(await owner.auth.signInWithPassword(credentials));
  const [{ event_id }] = checked(await owner.rpc("list_my_workspace_access"));
  stage = "local premium";
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
  );
  stage = "vendors";
  const vendors = checked(
    await owner
      .from("vendors")
      .insert(
        [name, "ספק אחר"].map((business_name) => ({
          business_name,
          category: "צילום",
          event_id,
        })),
      )
      .select("id,business_name"),
  );
  const vendor_id = vendors.find((v) => v.business_name === name).id;
  // Newest first by ID. Two timestamp ties straddle the 500-row boundaries.
  const expenses = Array.from({ length: 1003 }, () => randomUUID())
    .sort()
    .map((id, i) => ({
      id,
      event_id,
      vendor_id,
      category: "צילום",
      name: "פריט " + i,
      price: 10,
      created_at: new Date(
        Date.UTC(2026, 0, 1) + (1003 - (i === 500 || i === 1000 ? i - 1 : i)) * 1000,
      ).toISOString(),
    }));
  stage = "linked expenses";
  for (let i = 0; i < expenses.length; i += 100) {
    checked(await owner.from("expenses").insert(expenses.slice(i, i + 100)));
  }
  checked(
    await owner.from("expenses").insert({
      event_id,
      vendor_id: vendors.find((v) => v.business_name !== name).id,
      name: "הוצאה נפרדת",
      category: "צילום",
      price: 1,
    }),
  );
  return expenses
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .map((e) => e.name + " · " + e.category);
}

async function exercise(browser, expected) {
  stage = "local login";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    context.setDefaultTimeout(12000);
    await context.routeWebSocket(
      (url) => ![app, API_URL].includes(url.origin.replace(/^ws/, "http")),
      (ws) => ws.close(),
    );
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    await page.goto(app + "/vendors");
    await page.locator('input[type="email"]').fill(credentials.email);
    await page.locator('input[type="password"]').fill(credentials.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/vendors");
    const dialog = page.getByRole("dialog", { name, exact: true });
    const rows = dialog.getByRole("listitem");
    let failSecondPage = true;
    const offsets = [];
    await page.route(API_URL + "/rest/v1/expenses?**", async (route) => {
      const request = route.request();
      const params = new URL(request.url()).searchParams;
      if (request.method() !== "GET" || !params.has("vendor_id")) return route.continue();
      const offset = Number(params.get("offset"));
      offsets.push(offset);
      if (failSecondPage && offset === 500) {
        return route.fulfill({
          status: 403,
          json: { message: "Local page failure" },
          headers: { "access-control-allow-origin": app },
        });
      }
      return route.continue();
    });
    stage = "failed second page must not show a partial list";
    await button(page, name).click();
    await dialog.getByText("טעינת ההוצאות נכשלה.", { exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    assert.deepEqual(offsets, [0, 500]);
    stage = "retry all three pages without closing the dialog";
    failSecondPage = false;
    offsets.length = 0;
    await button(dialog, "נסו שוב").click();
    await rows.first().waitFor();
    assert.deepEqual(offsets, [0, 500, 1000]);
    assert.deepEqual(await rows.allTextContents(), expected);
  } finally {
    await context.close();
  }
}

try {
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
  );
  try {
    const expected = await seed();
    stage = "browser";
    const browser = await require("playwright")[engine].launch();
    try {
      await exercise(browser, expected);
    } finally {
      await browser.close();
    }
  } finally {
    checked(await service.auth.admin.deleteUser(user.id));
  }
  console.log("PASS", engine, "linked vendor expenses, page failure, retry, 1003 ordered rows");
} catch {
  throw Error("Vendor linked expense QA failed at " + stage);
}
