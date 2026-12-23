// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-contact-greetings.mjs <wedding-os-qa directory> [Playwright package root]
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
    const status = execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(status);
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
const admin = createClient(API_URL, SERVICE_ROLE_KEY, options).auth.admin;
const owner = createClient(API_URL, ANON_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");
const contacts = [
  { name: "דנה כהן", phone: "+972501000101", greeting: "דנית" },
  { name: "משפחת לוי", phone: "+972501000102", greeting: "אורי" },
  { name: "יוסי הררי", phone: "+972501000103", greeting: null },
];
const invited = contacts.filter((contact) => contact.greeting);
const createGuest = "create_workspace_guest_from_contact";
const setName = "set_workspace_guest_recipient_name";
const writes = [];

function checked({ error, data }) {
  if (error) throw Error("Local account or workspace request failed");
  return data;
}
const button = (root, name) => root.getByRole("button", { name, exact: true });
async function checkWidth(locator) {
  assert.ok(await locator.evaluate((el) => el.scrollWidth <= el.clientWidth), "Mobile overflow");
}

async function mobilePage(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== app && origin !== API_URL) return route.abort();
    if (
      origin === API_URL &&
      route.request().method() !== "OPTIONS" &&
      pathname.startsWith("/rest/v1/rpc/")
    ) {
      const rpc = pathname.split("/").at(-1);
      if (!/^(get|list|has|can|is)_/.test(rpc)) {
        writes.push(rpc);
        if (rpc !== createGuest && rpc !== setName) return route.abort();
      }
    }
    return route.continue();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  await context.addInitScript(
    (picked) => {
      Object.defineProperty(navigator, "contacts", {
        value: {
          async getProperties() {
            return ["name", "tel"];
          },
          async select(fields, options) {
            if (!options.multiple || !fields.includes("name") || !fields.includes("tel"))
              throw Error("Expected a multi-contact selection");
            return picked;
          },
        },
      });
    },
    contacts.map(({ name, phone }) => ({ name: [name], tel: [phone] })),
  );
  return context.newPage();
}

async function importContacts(page) {
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  await button(dialog, "בחרו אנשי קשר מהמכשיר").click();
  for (const { name, greeting } of contacts)
    await dialog.getByLabel("החלטה עבור " + name).selectOption(greeting ? "invite" : "decline");
  const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  const fields = contacts.map(({ name }) => review.getByLabel("שם לפנייה עבור " + name));
  const openReview = async () => {
    await button(dialog, "בדיקת שמות לפנייה").click();
    await review.waitFor();
    assert.equal(await fields[0].inputValue(), "דנה");
    assert.equal(await fields[1].inputValue(), "");
    assert.equal(await fields[2].count(), 0);
  };
  await openReview();
  await checkWidth(review);
  await fields[0].fill("נועה");
  await fields[1].fill("עמית");
  await button(review, "ביטול").click();
  await review.waitFor({ state: "hidden" });
  await dialog.getByText("0 מתוך 2 עם שם לפנייה בטיוטה").waitFor();
  await openReview();
  for (const [i, person] of invited.entries()) await fields[i].fill(person.greeting);
  await button(review, "החילו על הטיוטה").click();
  await review.waitFor({ state: "hidden" });
  await dialog.getByText("2 מתוך 2 עם שם לפנייה בטיוטה").waitFor();
  await checkWidth(dialog);
  assert.deepEqual(writes, [], "Reviewing names must never save guest or recipient data");
  await button(dialog, "שמור 2 מוזמנים שנבחרו").click();
  await dialog.getByText("2 מוזמנים כבר נשמרו במערכת").waitFor();
  assert.deepEqual(writes, [createGuest, setName, createGuest, setName]);
}

async function verifySaved(eventId) {
  const args = { _event_id: eventId };
  const guests = checked(await owner.rpc("list_workspace_guests", args));
  const names = checked(await owner.rpc("list_workspace_guest_recipient_names", args));
  assert.equal(guests.length, invited.length);
  assert.equal(names.length, invited.length);
  for (const { name, phone, greeting } of invited) {
    const guest = guests.find((row) => row.full_name === name);
    assert.equal(guest?.phone, phone);
    const recipient = names.find((row) => row.guest_id === guest.id);
    assert.equal(recipient?.phone_snapshot, phone);
    assert.equal(recipient.first_name, greeting);
  }
  return guests;
}

async function preview(page, guests) {
  await page.goto(app + "/rsvp");
  const open = button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד");
  await open.waitFor();
  await page.reload();
  await open.click();
  await button(page, "נוסח עם שם פרטי").click();
  const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  for (const { name, greeting } of invited) {
    await picker.selectOption(guests.find((row) => row.full_name === name).id);
    const text = page.locator("pre").filter({ hasText: "היי " + greeting + "," });
    await text.waitFor();
    assert.ok((await text.innerText()).includes("[קישור אישי ייווצר בעת שליחה]"));
    await checkWidth(text);
  }
  await checkWidth(page.locator("html"));
  assert.equal(writes.length, 4, "Preview must not issue links or record messages");
}

const browser = await chromium.launch();
let userId;
try {
  const page = await mobilePage(browser);
  const email = "qa-greetings-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  userId = checked(await admin.createUser({ email, password, email_confirm: true })).user.id;
  checked(await owner.auth.signInWithPassword({ email, password }));
  const event = checked(await owner.from("events").select("id").eq("owner_id", userId).single());
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
  await importContacts(page);
  const guests = await verifySaved(event.id);
  await preview(page, guests);
} finally {
  try {
    await browser.close();
  } finally {
    if (userId) checked(await admin.deleteUser(userId));
  }
}
console.log(
  "PASS mobile contact review, cancel, explicit import, persisted names and RSVP previews",
);
