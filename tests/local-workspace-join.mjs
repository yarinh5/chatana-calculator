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
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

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
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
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

const browser = await chromium.launch();
try {
  const owner = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  assert.ok(workspace.is_owner);
  for (const slow of [true, false]) await join(browser, owner, workspace.event_id, slow);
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
