// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-workspace-join.mjs <wedding-os-qa directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

// Append --confirmation with wedding-os-qa-auth (Mailpit on 45324, confirmation enabled).
const confirmationTest = process.argv.includes("--confirmation");
const {
  API_URL,
  ANON_KEY,
  app,
  service,
  chromium,
  webkit,
  created,
  checked,
  account,
  readLink,
  cleanupAccounts,
} = localAuthFixture(confirmationTest);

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
  const resend = scenario === "same tab";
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
  let originalLists = 0;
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
        originalLists++;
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
      let link = await readLink(email, path);
      if (resend) {
        stage = "waiting after initial signup without sending another email";
        const retry = original.getByRole("button", { name: "שלחו שוב את מייל האימות" });
        await retry.waitFor();
        assert.ok(await retry.isDisabled());
        let requests = 0;
        await original.route(API_URL + "/auth/v1/resend**", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          requests++;
          if (requests === 1) {
            return route.fulfill({
              status: 503,
              json: { message: "Temporary local mail failure" },
              headers: { "access-control-allow-origin": app },
            });
          }
          return route.continue();
        });
        // Auth and the browser use different clocks. Wait for the real cooldown
        // so that the next request exercises the same sequence as a user.
        await retry.click({ trial: true, timeout: 68000 });
        assert.equal(requests, 0);
        stage = "temporary delivery error preserves confirmation and invitation";
        await retry.click();
        await original
          .getByRole("alert")
          .filter({ hasText: /לא הצלחנו/ })
          .waitFor();
        assert.equal(requests, 1);
        assert.equal(accepts, 0);
        stage = "resending signup verification to the original workspace";
        await retry.click();
        await original.getByText("הבקשה התקבלה. בדקו את המייל ואת תיקיית הספאם.").waitFor();
        assert.ok(await retry.isDisabled());
        assert.equal(requests, 2);
        link = await readLink(email, path);
      }
      stage = "accepting once after email confirmation";
      await confirmation.goto(link);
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
        // The confirmation screen has no workspace. Exercise its explicit dashboard link
        // before releasing the original tab's first workspace response.
        assert.equal(originalLists, 0);
        await original.getByRole("link", { name: "מעבר לחשבון המחובר" }).click();
        await original.waitForURL(app + "/dashboard");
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
      stage = "late dashboard list on original tab";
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
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  const owner = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  assert.ok(workspace.is_owner);
  for (const slow of [true, false]) await join(browser, owner, workspace.event_id, slow);
  if (confirmationTest) {
    for (const scenario of ["new tab", "reloaded registration tab", "same tab"])
      await confirmSignup(browser, owner, workspace.event_id, scenario);
  } else {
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
    await cleanupAccounts();
  }
}
