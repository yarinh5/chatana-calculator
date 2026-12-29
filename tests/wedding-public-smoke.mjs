// After npm run build, run: node tests/wedding-public-smoke.mjs --wedding [Playwright package root]
// The only allowed request outside localhost is an anonymous read of an invalid RSVP link.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { preview } from "vite";

const [, , target, packageRoot] = process.argv;
if (target !== "--wedding")
  throw Error("Explicitly select --wedding for this read-only smoke test");
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");
const api = "https://ehafotldengktjwzjkch.supabase.co/rest/v1/rpc/get_public_rsvp";
const invalid = "qa-wedding-invalid";
const join = "/workspace/join/" + invalid;
const login = "/login?redirect=" + join;
const site = "http://127.0.0.1:8098";

async function verify(browser, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const failures = [];
  const forwarded = [];
  let calls = 0;
  try {
    await context.routeWebSocket("**/*", (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if ((req.headers().referer ?? "").includes(invalid)) forwarded.push(req.resourceType());
      if (url.origin === site && req.method() === "GET") return route.continue();
      if (
        url.origin === "https://fonts.googleapis.com" ||
        url.origin === "https://fonts.gstatic.com"
      )
        return route.abort();
      if (
        req.url() === api &&
        req.method() === "POST" &&
        req.postDataJSON()?._token === invalid &&
        ++calls === 1
      )
        return route.continue();
      failures.push("Unexpected network request blocked");
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", () => failures.push("Page error"));
    const fit = async (path) => {
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.dir === "rtl" &&
            document.documentElement.scrollWidth <= window.innerWidth,
        ),
        "RTL or layout failure at " + path,
      );
    };
    const loginReady = async () => {
      await page.getByRole("button", { name: "התחבר", exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, "/login");
    };

    await page.goto(site + "/");
    await page.getByRole("heading", { level: 1 }).first().waitFor();
    await fit("home");
    await page.goto(site + "/pricing");
    await page.getByRole("heading", { name: "מסלולי גישה" }).waitFor();
    for (const plan of ["ניסיון חינם", "Premium"])
      await page.getByText(plan, { exact: true }).first().waitFor();
    await fit("pricing");
    const protectedPaths = [
      "/dashboard",
      "/guests",
      "/workspace",
      "/rsvp",
      "/vendors",
      "/seating",
      "/tasks",
      "/documents",
      "/transport",
      "/notifications",
      "/market-prices",
      "/scenarios",
      "/admin/market-prices",
      "/admin",
    ];
    for (const path of protectedPaths) {
      await page.goto(site + path);
      await loginReady();
      await fit("login");
    }
    for (const path of [join, login]) {
      await page.goto(site + path);
      await loginReady();
      assert.equal(new URL(page.url()).searchParams.get("redirect"), join);
    }
    const response = page.waitForResponse(
      (r) => r.url() === api && r.request().method() === "POST",
    );
    const [, reply] = await Promise.all([page.goto(site + "/rsvp/" + invalid), response]);
    assert.equal(reply.status(), 200);
    const rows = await reply.json();
    assert.ok(Array.isArray(rows) && rows.length === 0, "Invalid RSVP must return no rows");
    await page.getByRole("heading", { name: "הקישור אינו זמין או שפג תוקפו" }).waitFor();
    await fit("public RSVP");
    assert.equal(calls, 1);
    assert.deepEqual(failures, []);
    assert.deepEqual(forwarded, [], "Requests included a personal link in the Referer header");
    console.log(
      "PASS Wedding anonymous public read, navigation, invitation redirect, private links and RTL",
      protectedPaths.length,
      "protected routes",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

const server = await preview({
  configFile: false,
  envFile: false,
  preview: { host: "127.0.0.1", port: 8098, strictPort: true, open: false },
});
try {
  const browser = await chromium.launch();
  try {
    for (const mobile of [true, false]) await verify(browser, mobile);
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
