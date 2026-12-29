// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-workspace-join.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
// Append --confirmation with wedding-os-qa-auth (Mailpit on 45324, confirmation enabled).
const confirmationTest = process.argv.includes("--confirmation");
const project = confirmationTest ? "wedding-os-qa-auth" : "wedding-os-qa";
if (
  !directory ||
  /^project_id\s*=\s*"([^"]+)"\s*$/m.exec(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )?.[1] !== project
)
  throw Error("Select the isolated " + project + " workspace");

function localKeys() {
  try {
    return JSON.parse(
      execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    throw Error("Unable to read local Supabase status");
  }
}
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, MAILPIT_URL } = localKeys();
if (
  API_URL !== (confirmationTest ? "http://127.0.0.1:45321" : "http://127.0.0.1:54321") ||
  !ANON_KEY ||
  !SERVICE_ROLE_KEY ||
  (confirmationTest && MAILPIT_URL !== "http://127.0.0.1:45324")
)
  throw Error("Local keys required");

const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");

const created = [];
function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function account() {
  const email = "qa-workspace-join-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create user",
  );
  created.push(user.id);
  const client = createClient(API_URL, ANON_KEY, options);
  checked(await client.auth.signInWithPassword({ email, password }), "sign in");
  return {
    id: user.id,
    email,
    password,
    client,
    async rpc(name, args) {
      return checked(await client.rpc(name, args), name);
    },
  };
}

async function join(browser, owner, eventId, slowInitialList) {
  const member = await account();
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: eventId,
    _email: member.email,
    _role: "guest_manager",
  });
  const path = "/workspace/join/" + invite.token;
  const context = await browser.newContext({
    viewport: slowInitialList ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: slowInitialList,
    hasTouch: slowInitialList,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const rpc = API_URL + "/rest/v1/rpc/";
  let accepts = 0;
  let reads = 0;
  let failRead = !slowInitialList;
  let initialWasPersonalOnly = false;
  let stage = "opening invitation";
  const initial = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  try {
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== app && url.origin !== API_URL) return route.abort();
      if (request.method() !== "POST") return route.continue();
      if (url.href === rpc + "list_my_workspace_access") {
        reads++;
        if (reads === 1) {
          // Capture the real pre-accept snapshot, then delay only its arrival in the browser.
          const response = await route.fetch({ maxRedirects: 0 });
          const rows = await response.json();
          initialWasPersonalOnly =
            rows.length === 1 && rows[0].is_owner && rows[0].event_id !== eventId;
          if (!slowInitialList) await route.fulfill({ response });
          initial.resolve();
          if (slowInitialList) {
            await accepted.promise;
            await route.fulfill({ response });
          }
          return;
        }
        await accepted.promise;
        if (failRead) return route.abort("failed");
      }
      if (url.href === rpc + "accept_event_invitation") {
        accepts++;
        await initial.promise;
      }
      return route.continue();
    });
    await page.goto(app + path);
    await page.locator('input[type="email"]').waitFor();
    assert.ok(new URL(page.url()).searchParams.get("redirect") === path);
    stage = "signing in and accepting";
    await page.locator('input[type="email"]').fill(member.email);
    await page.locator('input[type="password"]').fill(member.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.getByText("מרעננים את סביבת העבודה...", { exact: true }).waitFor();
    assert.ok(initialWasPersonalOnly);
    accepted.resolve();

    const retry = page.getByRole("button", { name: "נסו שוב" });
    const success = page.getByText("ההזמנה התקבלה בהצלחה.", { exact: true });
    stage = "fetching the new membership after accept";
    await retry.or(success).waitFor();
    if (slowInitialList) {
      assert.ok(await success.isVisible());
    } else {
      stage = "retrying only the failed membership read";
      assert.ok(await retry.isVisible());
      failRead = false;
      await retry.click();
    }
    stage = "checking selected workspace before and after reload";
    const picker = page.getByRole("combobox", { name: "בחירת Workspace" });
    await page.waitForURL(app + "/dashboard");
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await picker.waitFor();
      assert.ok((await picker.inputValue()) === eventId);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    assert.equal(accepts, 1);
    assert.ok(reads >= 3);
    console.log(
      "PASS invitation, single accept, selection and reload",
      slowInitialList ? "delayed initial read on mobile" : "failed refresh + retry on desktop",
    );
  } catch {
    // Keep invitations and local credentials out of traces and error output.
    throw Error(
      "Workspace join failed at " + stage + " (accepts=" + accepts + ", reads=" + reads + ")",
    );
  } finally {
    initial.resolve();
    accepted.resolve();
    await context.close();
  }
}

// Runs only against a disposable Supabase stack with local mail capture.
// Never print login links, invitation tokens, credentials or request errors.
async function confirmSignup(browser, owner, eventId, scenario) {
  const newTab = confirmationTest && scenario !== "same tab";
  const reloadBefore = scenario === "reloaded registration tab";
  const email = "qa-join-confirm-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: eventId,
    _email: email,
    _role: "guest_manager",
  });
  const path = "/workspace/join/" + invite.token;
  const context = await browser.newContext({
    viewport: newTab ? { width: 1280, height: 860 } : { width: 390, height: 844 },
    hasTouch: !newTab,
    isMobile: !newTab,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(9000);
  const original = await context.newPage();
  let stage = "registering from an invitation";
  let accepts = 0;
  let fromOriginal = 0;
  let messageId;
  const releaseList = Promise.withResolvers();
  try {
    const allowedPort = confirmationTest ? 45321 : 54321;
    await context.routeWebSocket(
      new RegExp("^wss?://(?!127\\.0\\.0\\.1:(8097|" + allowedPort + ")/)"),
      (ws) => ws.close(),
    );
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== app && url.origin !== API_URL) return route.abort();
      if (
        newTab &&
        request.method() === "POST" &&
        url.pathname === "/rest/v1/rpc/list_my_workspace_access" &&
        request.frame().page() === original
      ) {
        const response = await route.fetch({ maxRedirects: 0 });
        await releaseList.promise;
        return route.fulfill({ response });
      }
      if (request.method() === "POST" && url.pathname === "/rest/v1/rpc/accept_event_invitation") {
        accepts++;
        if (request.frame().page() === original) fromOriginal++;
      }
      return route.continue();
    });
    await original.goto(app + path);
    await original.getByRole("link", { name: /הירשם/ }).click();
    await original.getByLabel("שם מלא", { exact: true }).fill("בדיקת הזמנה");
    assert.ok(new URL(original.url()).searchParams.get("redirect") === path);
    await original.getByLabel("מייל", { exact: true }).fill(email);
    await original.getByLabel("סיסמא", { exact: true }).fill(password);
    await original.getByLabel("אישור סיסמא", { exact: true }).fill(password);
    await original.getByRole("button", { name: "צור חשבון", exact: true }).click();
    const confirmation = newTab ? await context.newPage() : original;
    if (confirmationTest) {
      await original.getByText("בדקו את המייל", { exact: true }).waitFor();
      await original.waitForURL(app + "/register");
      assert.ok(
        new URL(
          await original.getByRole("link", { name: "חזרה להתחברות" }).getAttribute("href"),
          app,
        ).searchParams.get("redirect") === path,
      );
      if (reloadBefore) {
        await original.reload();
        await original.getByRole("button", { name: "צור חשבון" }).waitFor();
      }
      assert.equal(accepts, 0);
      stage = "reading the locally captured confirmation";
      const mailApi = MAILPIT_URL + "/api/v1";
      const until = Date.now() + 5000;
      while (!messageId && Date.now() < until) {
        const mailbox = await fetch(
          mailApi + "/search?query=" + encodeURIComponent("to:" + email),
          {
            redirect: "error",
          },
        );
        const { messages } = await mailbox.json();
        messageId = messages.find((m) => m.To.some((to) => to.Address === email))?.ID;
        if (!messageId) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(messageId);
      const message = await (
        await fetch(mailApi + "/message/" + encodeURIComponent(messageId), { redirect: "error" })
      ).json();
      const url = new URL(message.HTML.match(/href="([^"]+)"/i)[1].replaceAll("&amp;", "&"));
      assert.ok(url.origin === API_URL && url.pathname === "/auth/v1/verify");
      assert.ok(url.searchParams.get("redirect_to") === app + path);
      stage = "accepting once after email confirmation";
      await confirmation.goto(url.href);
    } else {
      stage = "immediate sign-in after registration";
    }
    await confirmation.waitForURL(app + "/dashboard");
    const picker = confirmation.getByRole("combobox", { name: "בחירת Workspace" });
    await picker.waitFor();
    assert.ok((await picker.inputValue()) === eventId);
    if (newTab) {
      await original.bringToFront();
      if (reloadBefore) await original.waitForURL(app + "/dashboard");
      else {
        await original.getByText("כתובת המייל אומתה", { exact: true }).waitFor();
        await original.waitForURL(app + "/register");
      }
      // A delayed workspace response must not replace the choice persisted by
      // the tab that actually accepted the invitation.
      const selectedHere = () =>
        original.evaluate(
          (id) =>
            Object.keys(localStorage).some(
              (k) => k.startsWith("wb-active-workspace:") && localStorage.getItem(k) === id,
            ),
          eventId,
        );
      stage = "saved choice before late list";
      assert.ok(await selectedHere());
      stage = "late list on registration tab";
      const read = original.waitForResponse(
        (r) =>
          r.url() === API_URL + "/rest/v1/rpc/list_my_workspace_access" &&
          r.request().method() === "POST",
      );
      releaseList.resolve();
      await (await read).finished();
      await original.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      stage = "saved choice after late list";
      assert.ok(await selectedHere());
      assert.equal(fromOriginal, 0);
      stage = "original tab reload";
      await original.reload();
      await original.waitForURL(app + "/dashboard");
      const originalPicker = original.getByRole("combobox", { name: "בחירת Workspace" });
      await originalPicker.waitFor();
      stage = "original tab selected event";
      assert.ok((await originalPicker.inputValue()) === eventId);
      assert.equal(fromOriginal, 0);
    }
    assert.equal(accepts, 1);
    stage = "reloading the confirmed workspace";
    await confirmation.reload();
    await picker.waitFor();
    assert.ok((await picker.inputValue()) === eventId);
    assert.equal(accepts, 1);
    assert.ok(
      await confirmation.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    );
    console.log("PASS registration, single acceptance and persistent workspace", scenario);
  } catch {
    throw Error(
      "Confirmation flow failed at " +
        stage +
        " (accepts=" +
        accepts +
        ", registration tab=" +
        fromOriginal +
        ")",
    );
  } finally {
    releaseList.resolve();
    await context.close();
    const { users } = checked(await service.auth.admin.listUsers(), "cleanup lookup");
    const user = users.find((row) => row.email === email);
    if (user) created.push(user.id);
    if (messageId) {
      const cleanup = await fetch(MAILPIT_URL + "/api/v1/messages", {
        method: "DELETE",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: [messageId] }),
      });
      assert.ok(cleanup.ok, "Local mail cleanup failed");
    }
  }
}

const browser = await chromium.launch();
try {
  const owner = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  assert.ok(workspace.is_owner);
  if (confirmationTest) {
    for (const scenario of ["new tab", "reloaded registration tab", "same tab"])
      await confirmSignup(browser, owner, workspace.event_id, scenario);
  } else {
    for (const slow of [true, false]) await join(browser, owner, workspace.event_id, slow);
    const settings = await fetch(API_URL + "/auth/v1/settings", {
      redirect: "error",
      headers: { apikey: ANON_KEY },
    });
    if ((await settings.json()).mailer_autoconfirm === true)
      await confirmSignup(browser, owner, workspace.event_id, "immediate registration");
  }
} finally {
  try {
    await browser.close();
  } finally {
    // Removing collaborators first allows the event owner's cascade.
    let failed = false;
    for (const id of created.reverse()) {
      try {
        checked(await service.auth.admin.deleteUser(id), "cleanup");
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Local invitation cleanup failed");
  }
}
