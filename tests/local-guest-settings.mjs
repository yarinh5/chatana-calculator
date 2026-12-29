// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-guest-settings.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = JSON.parse(
  execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }),
);
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");

function checked({ error, data }, action) {
  if (error) throw Error(action + " failed (" + (error.code ?? "unknown") + ")");
  return data;
}

async function setup(userId, credentials) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "Local sign in");
  const { id } = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "Find local event",
  );
  const settings = () => owner.from("guest_settings");
  const edit = async (patch) =>
    checked(await settings().update(patch).eq("event_id", id).select("event_id").single(), "Edit");
  const verify = async (reserve, avg_envelope_price) => {
    const row = checked(
      await settings().select("reserve,avg_envelope_price").eq("event_id", id).single(),
      "Read back",
    );
    assert.deepEqual(row, { reserve, avg_envelope_price });
  };
  await edit({ reserve: 5, avg_envelope_price: 400 });
  const expire = async () =>
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: new Date(Date.now() - 30 * 86_400_000).toISOString(),
          trial_expires_at: new Date(Date.now() - 86_400_000).toISOString(),
        })
        .eq("event_id", id)
        .select("event_id")
        .single(),
      "Expire test workspace",
    );
  return { owner, id, edit, verify, expire };
}

const isWrite = (request) =>
  request.method() === "PATCH" && request.url().startsWith(API_URL + "/rest/v1/guest_settings?");

async function createAccount() {
  const credentials = {
    email: "qa-settings-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "Create local owner",
  );
  return { user, credentials };
}

async function exercise(browser, mobile) {
  const { user, credentials } = await createAccount();
  let context;
  let partner;
  try {
    const { owner, id, edit, verify, expire } = await setup(user.id, credentials);
    context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const missOnce = new Set([9, 14, 17]);
    let missingRead = false;
    const sent = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== app && url.origin !== API_URL) return route.abort();
      if (
        missingRead &&
        request.method() === "GET" &&
        url.pathname === "/rest/v1/guest_settings" &&
        url.searchParams.get("select")?.includes("avg_envelope_price")
      ) {
        missingRead = false;
        url.searchParams.set("event_id", "eq." + randomUUID());
        return route.continue({ url: url.href });
      }
      if (isWrite(request)) {
        const patch = request.postDataJSON();
        sent.push(patch);
        if (patch.reserve === 17 || patch.reserve === 19) await delay(1100);
        if (missOnce.delete(patch.reserve)) {
          // Exercise the real PostgREST response for an update matching no rows.
          url.searchParams.set("event_id", "eq." + randomUUID());
          return route.continue({ url: url.href });
        }
        // Let the simulator mount or the next edit debounce before this write reaches the DB.
        if (patch.reserve === 7 || patch.reserve === 12) await delay(1100);
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await page.getByRole("button", { name: "התחבר", exact: true }).click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    const navigate = async (name) => {
      if (mobile) {
        // Keyboard activation traverses the same mobile menu without waiting for two scrolls.
        await page.getByRole("button", { name: "תפריט" }).press("Enter");
        await page.getByRole("menuitem", { name, exact: true }).press("Enter");
      } else await page.getByRole("link", { name, exact: true }).click();
    };
    const written = async (value) => {
      const response = await page.waitForResponse(
        (r) => isWrite(r.request()) && r.request().postDataJSON().reserve === value,
      );
      assert.ok(response.ok(), "Unexpected settings response " + response.status());
    };
    const reserve = page.getByRole("spinbutton", { name: /רזרבה/ });
    assert.equal(await reserve.inputValue(), "5");
    await page.evaluate(() => {
      document.addEventListener("input", () => performance.mark("edited"), { once: true });
      document.addEventListener("click", (event) => {
        if (event.target.closest('a[href="/scenarios"]')) performance.mark("navigated");
      });
    });
    await Promise.all([written(7), reserve.fill("7").then(() => navigate("סימולציות"))]);
    const elapsed = await page.evaluate(
      () => performance.measure("quick navigation", "edited", "navigated").duration,
    );
    console.log(mobile ? "Mobile" : "Desktop", "SPA navigation after", Math.round(elapsed), "ms");
    assert.ok(elapsed < 500, "Navigation did not exercise the debounce window");
    await verify(7, 400);
    const base = page.getByRole("group", { name: "תרחיש בסיס · נתוני האירוע" });
    const seats = base.getByRole("spinbutton", { name: /שמורת מקומות/ });
    await seats.and(page.locator('input[value="7"]')).waitFor();
    await navigate("סקירה ותקציב");
    assert.equal(await reserve.inputValue(), "7");

    // The browser still has the old envelope value when another session edits it.
    await edit({ avg_envelope_price: 525 });
    await Promise.all([written(8), reserve.fill("8")]);
    await verify(8, 525);
    const envelope = page.getByRole("spinbutton", { name: /מחיר מעטפה ממוצע/ });
    await envelope.and(page.locator('input[value="525"]')).waitFor();

    await reserve.fill("9");
    const failure = page.getByText(/השינויים בהגדרות האורחים לא נשמרו/).first();
    await failure.waitFor();
    assert.equal(await reserve.inputValue(), "9");
    await verify(8, 525);
    const retry = page.getByRole("button", { name: "ניסיון שמירה נוסף" });
    await Promise.all([written(9), retry.click()]);
    await retry.waitFor({ state: "hidden" });
    await verify(9, 525);

    await Promise.all([
      written(12),
      written(13),
      (async () => {
        await Promise.all([page.waitForRequest(isWrite), reserve.fill("12")]);
        await reserve.fill("13");
      })(),
    ]);
    await verify(13, 525);
    assert.equal(await reserve.inputValue(), "13");
    await page.reload();
    assert.equal(await reserve.inputValue(), "13");
    assert.equal(await envelope.inputValue(), "525");

    if (!mobile) {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: /ייצוא JSON/ }).click(),
      ]);
      const chunks = [];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)).guests, {
        totalInvited: 250,
        attendanceRate: 80,
        reserve: 13,
        avgEnvelopePrice: 525,
      });
      await download.delete();
    }

    // A failed reserve is a draft. Editing the envelope must not resubmit that
    // reserve over a collaborator's newer change after navigating away and back.
    await reserve.fill("14");
    await failure.waitFor();
    await navigate("סימולציות");
    await seats.and(page.locator('input[value="13"]')).waitFor();
    await page.getByRole("link", { name: "חזרה לתקציב" }).waitFor();
    await edit({ reserve: 16 });
    await navigate("סקירה ותקציב");
    await failure.waitFor();
    assert.equal(await reserve.inputValue(), "14");
    const envelopeWrite = page.waitForResponse(
      (r) => isWrite(r.request()) && r.request().postDataJSON().avg_envelope_price === 550,
    );
    await envelope.fill("550");
    assert.ok((await envelopeWrite).ok());
    await verify(16, 550);
    assert.deepEqual(sent.at(-1), { avg_envelope_price: 550 });
    await retry.waitFor();
    await Promise.all([written(14), retry.click()]);
    await verify(14, 550);

    await retry.waitFor({ state: "hidden" });
    // A failure after the dashboard unmounts remains visible for this event.
    await reserve.fill("17");
    await navigate("סימולציות");
    const back = page.getByRole("link", { name: "חזרה לתקציב" });
    await back.waitFor();
    await back.click();
    await failure.waitFor();
    assert.equal(await reserve.inputValue(), "17");
    await page.getByRole("button", { name: "חזרה לערכים השמורים" }).click();
    await failure.waitFor({ state: "hidden" });
    assert.equal(await reserve.inputValue(), "14");
    await verify(14, 550);
    assert.equal(sent.filter((patch) => patch.reserve === 17).length, 1);

    // No returned row must not silently enable editing fabricated defaults.
    missingRead = true;
    await page.reload();
    await page.getByRole("heading", { name: "פירוט ההוצאות" }).waitFor();
    assert.ok(await reserve.isDisabled());
    await page.getByRole("button", { name: "טעינה חוזרת של ההגדרות" }).click();
    await reserve.and(page.locator('input[value="14"]:enabled')).waitFor();

    // Join another real local workspace. A → B → A while A is saving must
    // never apply A's reserve or a warning to B, or reload A's old value.
    partner = await createAccount();
    const other = await setup(partner.user.id, partner.credentials);
    const [invitation] = checked(
      await other.owner.rpc("create_event_invitation", {
        _email: credentials.email,
        _event_id: other.id,
        _role: "editor",
      }),
      "Local invitation",
    );
    checked(await owner.rpc("accept_event_invitation", { _token: invitation.token }), "Accept");
    await page.reload();
    const picker = page.getByRole("combobox", { name: "בחירת Workspace" });
    assert.equal(await picker.inputValue(), id);
    const pending = written(19);
    await reserve.fill("19");
    await picker.selectOption(other.id);
    await reserve.and(page.locator('input[value="5"]')).waitFor();
    assert.equal(await envelope.inputValue(), "400");
    assert.equal(await failure.count(), 0);
    await picker.selectOption(id);
    await Promise.all([pending, reserve.and(page.locator('input[value="19"]')).waitFor()]);
    await other.verify(5, 400);
    await verify(19, 550);

    // The server enforces expiry even if the workspace status has not refetched yet.
    await expire();
    const rejected = page.waitForResponse(
      (r) => isWrite(r.request()) && r.request().postDataJSON().reserve === 18,
    );
    await reserve.fill("18");
    assert.equal((await rejected).status(), 406);
    await failure.waitFor();
    assert.equal(await reserve.inputValue(), "18");
    await verify(19, 550);
    await navigate("סימולציות");
    await seats.and(page.locator('input[value="19"]')).waitFor();
    await page.getByText(/המנוי הסתיים. אפשר לחשב תרחישים/).waitFor();
    await navigate("סקירה ותקציב");
    await page.getByText("תקופת הניסיון הסתיימה", { exact: false }).first().waitFor();
    assert.ok(await reserve.isDisabled());
    assert.equal(await reserve.inputValue(), "19");
    assert.equal(await retry.count(), 0);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "Delete local owner");
      if (partner)
        checked(await service.auth.admin.deleteUser(partner.user.id), "Delete local partner");
    }
  }
}

const browser = await chromium.launch();
try {
  await exercise(browser, false);
  await exercise(browser, true);
} finally {
  await browser.close();
}
console.log(
  "PASS local guest settings SPA navigation, independent fields, zero rows, retry, discard, missing settings, delayed edits, workspace switches and expiry on desktop and mobile",
);
