// node tests/local-contact-collision.mjs <wedding-os-qa-batch directory> [Playwright root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { localCampaignStack } from "./campaign-local-stack.mjs";

const [, , directory, packageRoot] = process.argv.filter((arg) => arg !== "--webkit");
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, db } = localCampaignStack(directory);
assert.equal(db, "supabase_db_wedding-os-qa-batch");
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const mobile = process.argv.includes("--webkit");
const engine = mobile ? "webkit" : "chromium";
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const admin = createClient(API_URL, SERVICE_ROLE_KEY, options).auth.admin;
const ids = [];
let stage = "local accounts";
const button = (root, name) => root.getByRole("button", { name, exact: true });

function checked({ data, error }) {
  if (error) throw Error("Local fixture failed");
  return data;
}

async function account() {
  const email = "qa-contact-collision-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(await admin.createUser({ email, password, email_confirm: true }));
  ids.push(user.id);
  const client = createClient(API_URL, ANON_KEY, options);
  checked(await client.auth.signInWithPassword({ email, password }));
  return { email, password, rpc: async (name, args) => checked(await client.rpc(name, args)) };
}

async function exercise(browser) {
  const owner = await account();
  const partner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [{ token }] = await owner.rpc("create_event_invitation", {
    ...event,
    _email: partner.email,
    _role: "guest_manager",
  });
  await partner.rpc("accept_event_invitation", { _token: token });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const imports = [];
  try {
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|46321)\/)/, (ws) => ws.close());
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (request.method() === "POST" && pathname.startsWith("/rest/")) {
        if (pathname === "/rest/v1/rpc/import_workspace_contacts") {
          imports.push(request.postDataJSON()._contacts);
          if (mobile && imports.length === 1) return route.abort();
        } else if (!/^(list|get|is|can|has)_/.test(pathname.split("/").at(-1)))
          return route.abort();
      }
      return route.continue();
    });
    stage = "preview and select second phone";
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(app + "/guests");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/guests");
    const open = button(page, "ייבוא אנשי קשר מהטלפון");
    await open.click();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const tab = (name) => dialog.getByRole("tab", { name, exact: true });
    const decision = (name) => dialog.getByLabel("החלטה עבור " + name, { exact: true });
    const save = button(dialog, "שמור 3 מוזמנים שנבחרו");
    const selected = "+972500015942";
    let legacyRequest;
    await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
      name: "contacts.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        "שם פרטי,שם משפחה,טלפון,טלפון 2\r\n\u200fדנה\u200f,,0500015941,0500015942\r\n,יעל,0500015943,\r\nאיתן,,0500015944,",
      ),
    });
    await tab("סקירה ושמירה").click();
    for (const name of ["דנה", "יעל", "איתן"]) await decision(name).selectOption("invite");
    await dialog.getByLabel("מספר להזמנה").selectOption(selected);
    if (mobile) {
      stage = "freeze an unacknowledged batch on the device";
      await tab("ייבוא").click();
      await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
      await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
      await tab("סקירה ושמירה").click();
      await save.click();
      await dialog.getByText(/לחצו שוב על שמירה/).waitFor();
      await button(dialog, "סגור ושמור טיוטה במכשיר").click();
      await dialog.waitFor({ state: "hidden" });
      // Simulate a draft saved by a previous version before display names were
      // cleaned. A retry must carry its original ID and payload, including marks.
      legacyRequest = imports[0].map((row) =>
        row._full_name === "יעל" ? { ...row, _full_name: "\u200fיעל\u200f" } : row,
      );
      const prior = legacyRequest.find((row) => row._full_name === "\u200fיעל\u200f");
      assert.ok(prior);
      await page.evaluate(
        ({ _full_name, _request_id }) =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open("wb-contact-import-drafts");
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction("drafts", "readwrite");
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onabort = () => {
                db.close();
                reject(tx.error);
              };
              const store = tx.objectStore("drafts");
              const read = store.getAll();
              read.onsuccess = () => {
                const [draft] = read.result;
                const target = draft?.rows.find((row) => row.request?._request_id === _request_id);
                if (!target) return tx.abort();
                target.fullName = target.request._full_name = _full_name;
                store.put(draft);
              };
            };
          }),
        prior,
      );
    }

    stage = "partner imports selected number and creates shared family groups";
    const [result] = await partner.rpc("import_workspace_contacts", {
      ...event,
      _contacts: [
        {
          ...event,
          _request_id: randomUUID(),
          _full_name: "משפחת כהן",
          _group_size: 2,
          _phone: selected,
          _first_name: "דנה",
        },
      ],
    });
    assert.equal(result.outcome, "created");
    for (const [_full_name, _phone] of [
      ["מספר אחר", "0500015941"],
      ["בית ראשון", "050-001-5943"],
      ["בית שני", "+972500015943"],
    ])
      await partner.rpc("create_workspace_guest", { ...event, _full_name, _phone });
    if (mobile) {
      stage = "restore the original requests after another number also matched";
      await page.reload();
      await open.click();
      await button(dialog, "המשך טיוטה שמורה במכשיר").click();
      await save.waitFor();
      await button(dialog, "סגור ושמור טיוטה במכשיר").click();
      await dialog.waitFor({ state: "hidden" });
      stage = "legacy retry survives re-saving a restored draft";
      await page.reload();
      await open.click();
      await button(dialog, "המשך טיוטה שמורה במכשיר").click();
      await save.waitFor();
      assert.ok(await decision("דנה").isDisabled());
      assert.equal(await dialog.getByLabel("מספר להזמנה").inputValue(), selected);
    }
    stage = "resolve duplicate by submitted phone without choosing an ambiguous group";
    await save.click();
    const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
    await prepare.waitFor();
    await dialog.getByText("המספר משויך לקבוצה משפחת כהן · ללא קטגוריה").waitFor();
    await dialog.getByText("המספר משויך לכמה קבוצות באירוע.").waitFor();
    await dialog.getByText(selected, { exact: true }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /מספר אחר|בית ראשון|בית שני|500015941/);
    assert.equal(await dialog.getByText("כבר ברשימת המוזמנים", { exact: true }).count(), 2);
    assert.equal(imports.length, mobile ? 2 : 1);
    // Changing the target number clears the previously suggested greeting.
    assert.equal(imports[0].find((row) => row._full_name === "דנה")?._first_name, null);
    assert.equal(imports[0].find((row) => row._full_name === "יעל")?._first_name, null);
    if (mobile) assert.deepEqual(imports[1], legacyRequest);
    const guests = await owner.rpc("list_workspace_guests", event);
    assert.equal(guests.length, 5);
    assert.equal(guests.find((row) => row.id === result.imported_guest_id)?.full_name, "משפחת כהן");
    stage = "only the newly created group is selected";
    await prepare.click();
    await dialog.getByText(/נבחרו רק הקבוצות מהייבוא הנוכחי \(1\)/).waitFor();
    stage = "preview a valid greeting for the new group";
    assert.equal(imports.at(-1).find((row) => row._full_name === "איתן")?._first_name, "איתן");
    const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    await preview.waitFor();
    assert.equal(await preview.inputValue(), guests.find((row) => row.full_name === "איתן").id);
    assert.equal(await preview.locator("option").count(), 1);
  } finally {
    await context.close();
  }
}

const browser = await require("playwright")[engine].launch();
try {
  await exercise(browser);
  console.log("PASS", engine, "partner collision, exact phone and partial import audience");
} catch (error) {
  throw Error(engine + " at " + stage + " (" + error.name + ")");
} finally {
  await browser.close();
  for (const id of ids.reverse()) checked(await admin.deleteUser(id));
}
