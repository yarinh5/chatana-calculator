// Run alongside tests/local-browser-qa.mjs on the isolated wedding-os-qa-auth stack.
// node tests/local-workspace-acceptance.mjs <stack directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(true);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const rpc = API_URL + "/rest/v1/rpc/";

async function exercise(owner, eventId, phase) {
  const member = await account();
  const [personal] = await member.rpc("list_my_workspace_access");
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: eventId,
    _email: member.email,
    _role: "guest_manager",
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(9000);
  const stalled = phase.startsWith("stall-");
  if (stalled) await context.clock.install();
  const release = Promise.withResolvers();
  let accepts = 0;
  let checks = 0;
  let committed = false;
  let blocked = false;
  let stage = "sign in";
  try {
    const page = await context.newPage();
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const { origin, href } = new URL(route.request().url());
      if (origin !== API_URL && origin !== app) return route.abort();
      if (route.request().method() === "POST") {
        if (href === rpc + "get_my_invitation_acceptance") {
          checks++;
          if (phase === "offline" && checks === 1) return route.abort("failed");
          if (phase === "stall-verify" && checks === 1) {
            blocked = true;
            await release.promise;
            return route.abort("failed");
          }
        }
        if (href === rpc + "accept_event_invitation") {
          accepts++;
          if (phase === "before" && accepts === 1) return route.abort("failed");
          const response = await route.fetch({ maxRedirects: 0 });
          if (response.ok() && (await response.json())[0]?.event_id === eventId) {
            committed = true;
            if (["lost", "offline", "stall-verify"].includes(phase)) return route.abort("failed");
            if (phase === "accept" || phase === "stall-accept") {
              blocked = true;
              await release.promise;
            }
          }
          return route.fulfill({ response });
        }
        if (
          (phase === "refresh" || phase === "stall-refresh") &&
          committed &&
          !blocked &&
          href === rpc + "list_my_workspace_access"
        ) {
          const response = await route.fetch({ maxRedirects: 0 });
          blocked = true;
          await release.promise;
          return route.fulfill({ response });
        }
      }
      return route.continue();
    });
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(member.email);
    await page.locator('input[type="password"]').fill(member.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
    const key = "wb-active-workspace:" + member.id;
    await page.waitForFunction(
      ([k, id]) => localStorage.getItem(k) === id,
      [key, personal.event_id],
    );
    await page.goto(app + "/pricing");
    await page.getByText("המסלול הנוכחי נפתח בהרשמה", { exact: true }).waitFor();
    let pageErrors = 0;
    page.on("pageerror", () => pageErrors++);
    if (phase === "storage-write") {
      await page.evaluate((key) => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) throw new DOMException("Full", "QuotaExceededError");
          return write.call(this, name, value);
        };
      }, key);
    }
    stage = "open invitation";
    await page.evaluate((path) => {
      history.pushState({}, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, "/workspace/join/" + invite.token);
    const success = page.getByText("ההזמנה התקבלה בהצלחה.", { exact: true });
    if (stalled || phase === "accept" || phase === "refresh") {
      stage = "wait for " + phase;
      const until = Date.now() + 7000;
      while (!blocked && Date.now() < until) await page.waitForTimeout(30);
      assert.ok(blocked && committed);
      assert.ok((await page.evaluate((k) => localStorage.getItem(k), key)) === personal.event_id);
      if (stalled) await page.clock.fastForward(20_000);
    }
    if (phase === "storage-read" || phase === "storage-write") {
      stage = "select accepted workspace with " + phase;
      await success.waitFor({ timeout: 4000 });
      await page.waitForURL(app + "/dashboard");
      const picker = page.getByRole("combobox", { name: "בחירת Workspace" });
      assert.ok((await picker.inputValue()) === eventId);
      if (phase === "storage-read") {
        stage = "restore session with unreadable preference";
        await page.addInitScript((key) => {
          const read = Storage.prototype.getItem;
          Storage.prototype.getItem = function (name) {
            if (name === key) throw new DOMException("Denied", "SecurityError");
            return read.call(this, name);
          };
        }, key);
        await page.reload();
        assert.ok((await picker.inputValue()) === personal.event_id);
        // A failed read must not overwrite the last choice with the fallback.
        assert.ok((await page.evaluate((k) => localStorage[k], key)) === eventId);
      } else {
        stage = "manual switch without persistence";
        await picker.selectOption(personal.event_id);
        assert.ok((await picker.inputValue()) === personal.event_id);
        await picker.selectOption(eventId);
        assert.ok((await picker.inputValue()) === eventId);
        assert.ok((await page.evaluate((k) => localStorage.getItem(k), key)) === personal.event_id);
      }
      assert.equal(pageErrors, 0);
    } else if (stalled || ["lost", "offline", "before"].includes(phase)) {
      stage = "recover the accepted workspace";
      const retry = page.getByRole("button", { name: "נסו שוב", exact: true });
      if (stalled) await retry.or(success).waitFor({ timeout: 3000 });
      if (phase !== "lost" && phase !== "stall-accept") {
        await retry.waitFor();
        assert.equal(await success.count(), 0);
        assert.equal(accepts, 1);
        assert.equal(checks, phase === "stall-refresh" ? 0 : 1);
        assert.equal(committed, phase !== "before");
        assert.ok((await page.evaluate((k) => localStorage.getItem(k), key)) === personal.event_id);
        await retry.click();
      }
      await success.waitFor();
      const expectedChecks = ["offline", "stall-verify"].includes(phase) ? 2 : 1;
      assert.equal(checks, phase === "stall-refresh" ? 0 : expectedChecks);
      await page.waitForURL(app + "/dashboard");
      assert.ok(
        (await page.getByRole("combobox", { name: "בחירת Workspace" }).inputValue()) === eventId,
      );
    } else {
      stage = "wait for " + phase;
      if (phase === "success") await success.waitFor();
      assert.ok(committed);
      stage = "return during " + phase;
      await page.goBack();
      const pricing = page.getByRole("heading", { name: "מסלולי גישה", exact: true });
      await pricing.waitFor();
      release.resolve();
      // Wait beyond the invitation's 900 ms navigation timer.
      await page.waitForTimeout(1300);
      stage = "preserve current page after " + phase;
      assert.ok(await pricing.isVisible());
      if (phase !== "success") {
        stage = "preserve active workspace";
        assert.ok((await page.evaluate((k) => localStorage.getItem(k), key)) === personal.event_id);
      }
    }
    stage = "persist once";
    const memberships = await member.rpc("list_my_workspace_access");
    assert.equal(memberships.filter((r) => r.event_id === eventId).length, 1);
    assert.equal(accepts, phase === "before" ? 2 : 1);
    console.log("PASS invitation", phase);
  } catch {
    // Avoid recording the URL, token, user IDs or browser request payloads.
    throw Error(
      phase + " failed at " + stage + " (writes=" + accepts + ", committed=" + committed + ")",
    );
  } finally {
    release.resolve();
    await context.close();
  }
}

try {
  const owner = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  const phases = [
    "storage-write",
    "storage-read",
    "stall-accept",
    "stall-verify",
    "stall-refresh",
    "accept",
    "refresh",
    "success",
    "lost",
    "offline",
    "before",
  ];
  for (const phase of phases) {
    try {
      await exercise(owner, workspace.event_id, phase);
    } catch (error) {
      process.exitCode = 1;
      console.error(error.message);
    }
  }
} finally {
  await browser.close();
  await cleanupAccounts();
}
