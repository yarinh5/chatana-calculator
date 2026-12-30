// node tests/local-public-entry.mjs <wedding-os-qa directory> [Playwright package root]
// Build locally with the loopback API. Don't start a second server on port 8097.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build, preview } from "vite";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, chromium, account, cleanupAccounts } = localAuthFixture(false);
const config = {
  envFile: false,
  logLevel: "error",
  define: {
    "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(API_URL),
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify(ANON_KEY),
  },
  build: { outDir: "node_modules/.vite-public-qa", emptyOutDir: false },
  preview: { host: "127.0.0.1", port: 8097, strictPort: true },
};
await build(config);
const server = await preview(config);
let browser;

async function open(path, storageState, mobile = true) {
  const context = await browser.newContext({
    storageState,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 850 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
  });
  const js = new Set();
  const media = new Set();
  const api = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (origin === app) {
      if (pathname.endsWith(".js")) js.add(pathname);
      if (pathname.endsWith(".mp4")) media.add(pathname);
    } else if (origin === API_URL) {
      if (request.method() !== "OPTIONS") api.push(pathname);
    } else return route.abort();
    return route.continue();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(app + path);
  await page.waitForLoadState("networkidle");
  const files = Array.from(js, (p) => readFileSync(config.build.outDir + p));
  console.log(storageState ? "signed in" : "guest", path.startsWith("/rsvp/") ? "RSVP" : path, {
    jsBytes: files.reduce((sum, file) => sum + file.length, 0),
    gzipBytes: files.reduce((sum, file) => sum + gzipSync(file).length, 0),
    uniqueVideos: media.size,
    apiRequests: api.length,
  });
  return { page, api, media, context };
}

async function landing(mobile) {
  const { page, api, media, context } = await open("/", undefined, mobile);
  const video = page.locator("video");
  assert.equal(await video.count(), 5);
  assert.deepEqual(api, []);
  assert.deepEqual([...media], ["/media/videos/video-intro.mp4"], "Only the hero should load");
  for (const index of [0, 1, 2, 3, 4, 0]) {
    await video
      .nth(index)
      .evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.waitForFunction((active) => {
      const videos = Array.from(document.querySelectorAll("video"));
      return videos.every((el, i) => (i === active ? !el.paused && el.currentTime > 0 : el.paused));
    }, index);
  }
  assert.equal(media.size, 4);
  await context.close();
}

async function invitation() {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const [guest] = await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: "משפחת שקד",
    _group_size: 2,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: guest.id });
  // Before any client scripts run, a real invitation has the exact same
  // static response as an unknown token. Do not log either body on failure.
  const previewHtml = async (key) => {
    const res = await fetch(app + "/rsvp/" + key, { redirect: "error" });
    assert.ok(res.ok && res.headers.get("referrer-policy") === "strict-origin");
    return res.text();
  };
  const html = await previewHtml(token);
  assert.ok(html === (await previewHtml("qa-wedding-invalid")));
  assert.ok(
    html.includes("אישור הגעה לחתונה") && !html.includes(token) && !html.includes("משפחת שקד"),
  );
  const login = await open("/login");
  await login.page.locator('input[type="email"]').fill(owner.email);
  await login.page.locator('input[type="password"]').fill(owner.password);
  await Promise.all([
    login.page.waitForResponse(
      (r) =>
        r.url() === API_URL + "/rest/v1/rpc/list_my_workspace_access" &&
        r.ok() &&
        r.request().method() === "POST",
    ),
    login.page.getByRole("button", { name: "התחבר", exact: true }).click(),
  ]);
  await login.page.waitForURL(app + "/dashboard");
  const session = await login.context.storageState();
  await login.context.close();

  for (const state of [undefined, session]) {
    const { page, context, api } = await open("/rsvp/" + token, state);
    await page.getByText("משפחת שקד", { exact: true }).waitFor();
    assert.ok((await page.title()).includes("אישור הגעה לחתונה"));
    assert.deepEqual(
      api,
      ["/rest/v1/rpc/get_public_rsvp"],
      "Invitation should read only public RSVP data",
    );
    if (state) {
      await page.getByRole("button", { name: "מגיעים", exact: true }).click();
      await Promise.all([
        page.waitForResponse(
          (r) =>
            r.url() === API_URL + "/rest/v1/rpc/get_public_rsvp" &&
            r.request().method() === "POST" &&
            r.ok(),
        ),
        page.getByRole("button", { name: "שמירת אישור הגעה" }).click(),
      ]);
      await page.getByText(/^נשמר:/).waitFor();
      assert.deepEqual(api.slice(1), [
        "/rest/v1/rpc/submit_public_rsvp_if_current",
        "/rest/v1/rpc/get_public_rsvp",
      ]);
      const [row] = await owner.rpc("list_workspace_rsvps", { _event_id: event_id });
      assert.equal(row.confirmed_count, 2);
      await page.goto(app + "/rsvp");
      await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").waitFor();
      await page.goto(app + "/admin");
      await page.waitForURL(app + "/dashboard");
    } else {
      await page.goto(app + "/rsvp");
      await page.waitForURL(app + "/login");
      await page.locator('input[type="email"]').waitFor();
      await page.goto(app + "/pricing");
      await page.getByRole("heading", { name: "מסלולי גישה" }).waitFor();
    }
    await context.close();
  }
}

try {
  browser = await chromium.launch();
  await invitation();
  await landing(true);
  await landing(false);
  console.log("PASS public invitation, authenticated management and landing video playback");
} catch (error) {
  // Browser failures can contain a full guest URL.
  console.error(
    error.name,
    error.message.split("\n")[0].replace(/\/rsvp\/\S+/g, "/rsvp/[redacted]"),
  );
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
    await cleanupAccounts();
  } finally {
    await server.close();
  }
}
