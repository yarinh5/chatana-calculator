// After npm run build, run: node tests/wedding-public-smoke.mjs --wedding [Playwright package root] [--webkit]
// --hosted-wedding checks the public app instead. Both targets use a new browser
// context and only one anonymous API read per viewport with a known invalid token.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { preview } from "vite";

const [, , target, packageRoot] = process.argv.filter((arg) => arg !== "--webkit");
const hosted = target === "--hosted-wedding";
if (!hosted && target !== "--wedding")
  throw Error("Select --wedding (local build) or --hosted-wedding (public site)");
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium, webkit } = require("playwright");
const api = "https://ehafotldengktjwzjkch.supabase.co/rest/v1/rpc/get_public_rsvp";
const invalid = "qa-wedding-invalid";
const join = "/workspace/join/" + invalid;
const login = "/login?redirect=" + join;
const site = hosted ? "https://wed-calculator.vercel.app" : "http://127.0.0.1:8098";

async function verify(browser, mobile) {
  // Playwright disposes fetched responses when their browser context closes.
  const staticAssets = new Map();
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const failures = [];
  const forwarded = new Set();
  const unprotected = new Set();
  const previewIssues = new Set();
  const missing = [];
  let calls = 0;
  try {
    await context.routeWebSocket("**/*", (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const referer = req.headers().referer ?? "";
      if (referer.includes(invalid)) {
        const source = referer.includes("/rsvp/") ? "RSVP" : "workspace";
        const destination = url.origin === site ? "same-site" : "external";
        forwarded.add([source, destination, req.resourceType()].join(" "));
      }
      if (url.origin === site && req.method() === "GET") {
        // Routing disables browser caching. Fetch each immutable bundle just once.
        if (hosted && /^\/assets\/[\w.-]+-[\w-]+\.(js|css)$/.test(url.pathname) && !url.search) {
          if (!staticAssets.has(url.href)) {
            const asset = await route.fetch({ maxRedirects: 0 });
            if (asset.status() !== 200) {
              failures.push("Failed to load static asset");
              return route.abort();
            }
            staticAssets.set(url.href, asset);
          }
          return route.fulfill({ response: staticAssets.get(url.href) });
        }
        return route.continue();
      }
      if (
        url.origin === "https://fonts.googleapis.com" ||
        url.origin === "https://fonts.gstatic.com"
      )
        return route.abort();
      if (
        req.url() === api &&
        req.method() === "POST" &&
        req.postDataJSON()?._token === invalid &&
        Object.keys(req.postDataJSON()).length === 1 &&
        ++calls === 1
      )
        return route.continue();
      failures.push("Unexpected network request blocked");
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", () => failures.push("Page error"));
    const visit = async (path) => {
      const response = await page.goto(site + path);
      assert.equal(response?.status(), 200, "Expected the app shell for " + path);
      assert.equal(new URL(page.url()).origin, site, "Unexpected navigation");
      const policy = await response.headerValue("referrer-policy");
      if (path.includes(invalid) && !["strict-origin", "no-referrer"].includes(policy))
        unprotected.add(path.split("/")[1].split("?")[0]);
      // Link preview clients see the initial HTML, before the router or auth can run.
      if ([join, "/", "/rsvp", "/workspace", login, "/rsvp/" + invalid].includes(path)) {
        const expected =
          path === join
            ? "הזמנה לתכנון משותף"
            : path === "/rsvp/" + invalid
              ? "אישור הגעה לחתונה"
              : "תכנון חתונה";
        const head = (await response.text()).split("</head>")[0];
        const valid = await page.evaluate(
          ({ head, expected }) => {
            const doc = new DOMParser().parseFromString(head, "text/html");
            const meta = (name) =>
              doc.querySelector(`meta[name="${name}"],meta[property="${name}"]`)?.content;
            return (
              doc.title.includes(expected) &&
              doc.title.includes("Wedding Budget IL") &&
              meta("og:title") === doc.title &&
              meta("og:description") === meta("description") &&
              !!meta("description") &&
              (expected === "תכנון חתונה" ||
                (meta("robots")?.includes("noindex") && meta("robots")?.includes("nofollow")))
            );
          },
          { head, expected },
        );
        if (
          !valid ||
          head.includes(invalid) ||
          /מחירי שוק 2025|מחירים אמיתיים|רווח מהמעטפות/.test(head)
        )
          previewIssues.add(expected);
      }
    };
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

    await visit("/");
    await page.getByRole("heading", { level: 1 }).first().waitFor();
    assert.ok((await page.title()).includes("Wedding Budget IL"));
    assert.ok(await page.evaluate(() => window.isSecureContext && window.top === window.self));
    await fit("home");
    await visit("/pricing");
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
      await visit(path);
      const notFound = page.getByRole("heading", { name: "העמוד לא נמצא" });
      await page.getByRole("button", { name: "התחבר", exact: true }).or(notFound).waitFor();
      if (await notFound.isVisible()) {
        missing.push(path);
        continue;
      }
      await loginReady();
      await fit("login");
    }
    for (const path of [join, login]) {
      await visit(path);
      await loginReady();
      assert.equal(new URL(page.url()).searchParams.get("redirect"), join);
      if ((await page.title()).includes("הזמנה לתכנון משותף"))
        failures.push("Invitation title persisted after login redirect");
    }

    // Only follow links. Never submit registration, recovery or a password on Wedding.
    const link = (name) => page.getByRole("link", { name, exact: true });
    const hasInvitation = () => new URL(page.url()).searchParams.get("redirect") === join;
    const backFromRecovery = async (invited) => {
      const back = link("חזרה להתחברות");
      await back.waitFor();
      assert.equal(page.url(), site + "/forgot-password");
      await fit("forgot password");
      await back.click();
      await loginReady();
      if (hasInvitation() !== invited)
        failures.push(
          invited ? "Invitation lost during recovery" : "Unexpected invitation after reset",
        );
    };
    await link("עדיין אין לך חשבון? הירשם").click();
    await page.getByRole("button", { name: "צור חשבון", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/register");
    if (!hasInvitation()) failures.push("Invitation lost on registration page");
    await fit("register");
    await link("התחבר").click();
    await loginReady();
    if (!hasInvitation()) failures.push("Invitation lost returning from registration");
    await link("שכחת סיסמא?").click();
    await backFromRecovery(true);

    await visit("/reset-password");
    const requestNew = link("בקשת קישור חדש");
    const passwordField = page.locator('input[type="password"]');
    await requestNew.or(passwordField.first()).first().waitFor();
    await fit("reset password");
    if ((await passwordField.count()) || !(await requestNew.isVisible())) {
      failures.push("Bare reset URL must offer a new link without password fields");
    } else {
      await requestNew.click();
      await backFromRecovery(false);
    }

    const response = page.waitForResponse(
      (r) => r.url() === api && r.request().method() === "POST",
    );
    const [, reply] = await Promise.all([visit("/rsvp/" + invalid), response]);
    assert.equal(reply.status(), 200);
    const rows = await reply.json();
    assert.ok(Array.isArray(rows) && rows.length === 0, "Invalid RSVP must return no rows");
    await page.getByRole("heading", { name: "הקישור אינו זמין או שפג תוקפו" }).waitFor();
    await fit("public RSVP");
    assert.equal(calls, 1);
    if (missing.length) failures.push("Routes rendered Not Found: " + missing.join(", "));
    if (previewIssues.size)
      failures.push("Incorrect public link metadata: " + Array.from(previewIssues).join(", "));
    if (unprotected.size)
      failures.push("Missing invitation response policy: " + Array.from(unprotected).join(", "));
    if (forwarded.size)
      failures.push("Invitation marker in Referer: " + Array.from(forwarded).join(", "));
    console.log(site, mobile ? "mobile" : "desktop", {
      protectedRoutes: protectedPaths.length - missing.length,
      anonymousRsvpReads: calls,
      failures,
    });
    return failures;
  } finally {
    await context.close();
  }
}

const server = hosted
  ? null
  : await preview({
      envFile: false,
      preview: {
        host: "127.0.0.1",
        port: 8098,
        strictPort: true,
        open: false,
      },
    });
try {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    console.log("Public smoke", browser.browserType().name(), browser.version());
    const failures = [];
    for (const mobile of [true, false]) failures.push(...(await verify(browser, mobile)));
    assert.equal(failures.length, 0, "Wedding public smoke checks failed");
  } finally {
    await browser.close();
  }
} finally {
  await server?.close();
}
