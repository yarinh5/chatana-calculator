// node tests/local-rsvp-share-origin.mjs <isolated sync directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use only the isolated local sync stack");
const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
assert.equal(app, "http://127.0.0.1:8097");
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "setup";

// The browser sees the requested site origin. Every response comes from loopback.
// Never follow redirects or forward a request to the simulated site or WhatsApp.
async function exercise(origin, environment) {
  const testOnly = environment !== "public";
  stage = "fixtures";
  const owner = await account();
  const [{ event_id, event_name }] = await owner.rpc("list_my_workspace_access");
  const name = "משפחת לוי";
  await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: name,
    _group_size: 2,
    _phone: "050-123-4567",
  });
  const mobile = {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  };
  const context = await browser.newContext(mobile);
  try {
    let attemptedShare = false;
    // WebKit blocks HTTPS pages from reaching HTTP loopback before Playwright
    // sees the request. Point only its Supabase URL at a same-origin QA proxy.
    const proxy =
      process.argv.includes("--webkit") && environment !== "LAN" ? origin + "/__qa_api" : null;
    const serveLocally = async (session) => {
      await session.routeWebSocket(/.*/, (ws) => ws.close());
      await session.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === API_URL || (proxy && url.href.startsWith(proxy + "/"))) {
          const target = url.origin === API_URL ? url.href : API_URL + url.href.slice(proxy.length);
          const response = await route.fetch({ url: target, maxRedirects: 0 });
          if (response.status() >= 300 && response.status() < 400) return route.abort();
          return route.fulfill({ response });
        }
        if (url.origin !== origin || request.method() !== "GET") {
          if (url.hostname === "wa.me") attemptedShare = true;
          return route.abort();
        }
        const response = await session.request.get(app + url.pathname + url.search, {
          maxRedirects: 0,
        });
        if (!response.ok()) return route.abort();
        if (proxy && url.pathname === "/src/integrations/supabase/client.ts") {
          const script = (await response.text()).replaceAll(API_URL, proxy);
          return route.fulfill({ contentType: "text/javascript; charset=utf-8", body: script });
        }
        if (request.resourceType() === "document") {
          // Suppress speculative DNS preconnects to third-party font servers.
          const html = (await response.text()).replace(/<link\b[^>]*href="https:[^>]*>/g, "");
          return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
        }
        return route.fulfill({ response });
      });
    };
    await serveLocally(context);
    await context.addInitScript(() => {
      const calls = { clipboard: [], windows: [] };
      window.shareCalls = calls;
      window.open = (...args) => {
        calls.windows.push(args);
        return null;
      };
      Object.defineProperty(navigator, "clipboard", {
        value: {
          async writeText(value) {
            calls.clipboard.push(value);
          },
        },
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    stage = "login page";
    await page.goto(origin + "/login");
    await page.locator("input[type=email]").fill(owner.email);
    await page.locator("input[type=password]").fill(owner.password);
    stage = "local auth";
    await button(page, "התחבר").click();
    await page.waitForURL(origin + "/dashboard");
    stage = "RSVP list";
    await page.goto(origin + "/rsvp");
    await button(page, "קישור").click();
    const dialog = page.getByRole("dialog");
    const warning = dialog.getByText(/לבדיקה בלבד/);
    stage = "warning before issue";
    await dialog.waitFor();
    if (testOnly) await warning.first().waitFor();
    else assert.equal(await warning.count(), 0);
    if (environment === "deployment")
      assert.ok(await dialog.getByText(/כניסה ל־Vercel/).isVisible());
    stage = "issue personal link";
    await button(dialog, "יצירת קישור אישי").click();
    const link = await dialog.getByLabel("קישור אישי לאישור הגעה").inputValue();
    const url = new URL(link);
    assert.ok(
      url.origin === origin && /^\/rsvp\/[^/]+$/.test(url.pathname) && !url.search && !url.hash,
    );
    const response = await owner.rpc("get_public_rsvp", {
      _token: url.pathname.slice("/rsvp/".length),
    });
    assert.equal(response.length, 1);
    assert.equal(response[0].guest_name, name);
    const message = [
      "היי " + name + " 💍",
      event_name?.trim() || "החתונה שלנו",
      "נשמח שתעדכנו אותנו אם תוכלו להגיע",
      link,
    ].join("\n");
    const open = button(dialog, "פתיחת WhatsApp");
    const calls = () => page.evaluate(() => window.shareCalls);
    assert.deepEqual(await calls(), { clipboard: [], windows: [] });
    stage = "manual copy";
    await button(dialog, "העתק הודעה").click();
    assert.deepEqual(await calls(), { clipboard: [message], windows: [] });
    stage = "WhatsApp eligibility";
    if (testOnly) {
      assert.ok(await warning.first().isVisible());
      assert.ok(await open.isDisabled());
      await open.evaluate((button) => button.click());
      assert.equal((await calls()).windows.length, 0);
    } else {
      assert.ok(await open.isEnabled());
      await open.click();
      const { windows } = await calls();
      assert.equal(windows.length, 1);
      const [target, destination, features] = windows[0];
      assert.equal(target, "https://wa.me/972501234567?text=" + encodeURIComponent(message));
      assert.equal(destination, "_blank");
      assert.equal(features, "noopener,noreferrer");
    }
    stage = "no send or contact side effects";
    assert.ok(!attemptedShare);
    const [state] = await owner.rpc("list_workspace_rsvps_with_link_id", { _event_id: event_id });
    assert.equal(state.last_contact_at, null);
    assert.equal(state.last_reminder_at, null);
    assert.equal(state.status, "not_sent");
    if (!testOnly) {
      stage = "guest follows the exact invitation from the simulated WhatsApp handoff";
      const [[target]] = (await calls()).windows;
      const destination = new URL(target).searchParams.get("text").split("\n").at(-1);
      assert.ok(destination === link);
      const guest = await browser.newContext(mobile);
      try {
        await serveLocally(guest);
        const invitation = await guest.newPage();
        invitation.setDefaultTimeout(12000);
        await invitation.goto(destination);
        await invitation.getByText(name, { exact: true }).waitFor();
        await button(invitation, "מגיעים").click();
        await button(invitation, "שמירת אישור הגעה").click();
        await invitation.getByText(/^נשמר: אישרו .*2 מגיעים/).waitFor();
        const [reply] = await owner.rpc("list_workspace_rsvps_with_link_id", {
          _event_id: event_id,
        });
        assert.equal(reply.guest_id, state.guest_id);
        assert.equal(reply.status, "confirmed");
        assert.equal(reply.confirmed_count, 2);
        assert.ok(!attemptedShare);
        console.log("PASS fresh guest browser confirms both invitees via exact message link");
      } finally {
        await guest.close();
      }
    }
    console.log(
      "PASS simulated",
      environment,
      "personal RSVP link, clipboard, sharing guard, unchanged status",
    );
  } finally {
    await context.close();
  }
}
try {
  await exercise("https://wed-calculator-abcdef123-demo-team.vercel.app", "deployment");
  await exercise("https://wedding.example.test", "public");
  await exercise("http://192.168.1.249:8080", "LAN");
} catch (error) {
  // Omit browser diagnostics, which can include tokens and fixture credentials.
  throw Error("Local RSVP sharing failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
