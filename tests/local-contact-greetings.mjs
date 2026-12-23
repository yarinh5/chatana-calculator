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

async function qaPage(browser, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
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
  if (mobile)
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
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  await button(dialog, "בחרו אנשי קשר מהמכשיר").click();
  await dialog.getByRole("tab", { name: "בוחרים את המוזמנים", selected: true }).waitFor();
  const firstCard = dialog.getByText(contacts[0].name, { exact: true });
  await firstCard.waitFor();
  const box = await firstCard.boundingBox();
  assert.ok(
    box && box.y >= 0 && box.y + box.height < page.viewportSize().height,
    "First card visible without scrolling",
  );
  await button(dialog, "להזמין").click();
  await button(dialog, "בטל בחירה אחרונה").click();
  await firstCard.waitFor();
  const swipe = async (name, delta) => {
    const heading = dialog.getByRole("heading", { name, exact: true });
    await heading.waitFor();
    const rect = await heading.boundingBox();
    const x = page.viewportSize().width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 6 });
    await page.mouse.up();
  };
  await swipe(contacts[0].name, 105);
  await swipe(contacts[1].name, -105);
  await dialog.getByRole("heading", { name: contacts[2].name }).waitFor();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  const decision = (i) => dialog.getByLabel("החלטה עבור " + contacts[i].name);
  assert.equal(await decision(0).inputValue(), "invite");
  assert.equal(await decision(1).inputValue(), "decline");
  assert.equal(await decision(2).inputValue(), "");
  await decision(1).selectOption("invite");
  await decision(2).selectOption("decline");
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

async function signIn(page, email, password) {
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
}

async function reviewDesktopFile(page) {
  const before = writes.length;
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  await dialog.getByText("בחירת אנשי קשר מהמכשיר דורשת", { exact: false }).waitFor();
  const file = {
    name: "contacts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Name,Given Name,Phone,Phone 2\nשירה בר,שירה,0501000700,0501000701\nגל אור,,0501000702,",
    ),
  };
  await dialog.locator("input[type=file]").setInputFiles(file);
  const card = dialog.locator('[aria-label^="שירה בר,"]');
  await card.press("ArrowRight");
  await dialog.getByText("גל אור", { exact: true }).waitFor();
  await page.keyboard.press("ArrowLeft");
  await dialog.getByText("סיימתם לבחור.", { exact: false }).waitFor({ timeout: 3500 });
  await button(dialog, "לסקירה ושמירה").click();
  await dialog.getByText("1 מתוך 1 עם שם לפנייה בטיוטה").waitFor();
  await dialog.getByLabel("מספר להזמנה").selectOption("+972501000701");
  await dialog.getByText("0 מתוך 1 עם שם לפנייה בטיוטה").waitFor();
  await button(dialog, "בדיקת שמות לפנייה").click();
  const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  const field = review.getByLabel("שם לפנייה עבור שירה בר");
  assert.equal(await field.inputValue(), "");
  await field.fill("שם123");
  assert.ok(await button(review, "החילו על הטיוטה").isDisabled());
  await field.fill("שיר");
  await button(review, "החילו על הטיוטה").click();
  await review.waitFor({ state: "hidden" });
  await tab("ייבוא").click();
  const cancelled = page.waitForEvent("dialog", { timeout: 5000 }).then(async (question) => {
    assert.equal(question.type(), "confirm");
    await question.dismiss();
  });
  await dialog.locator("input[type=file]").setInputFiles(file);
  await cancelled;
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await page.reload();
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  assert.equal(await dialog.getByLabel("מספר להזמנה").inputValue(), "+972501000701");
  await button(dialog, "בדיקת שמות לפנייה").click();
  assert.equal(await field.inputValue(), "שיר");
  await button(review, "ביטול").click();
  await checkWidth(dialog);
  assert.equal(writes.length, before, "Restoring a device draft must not write guests");
}

const browser = await chromium.launch();
let userId;
try {
  const page = await qaPage(browser, true);
  const email = "qa-greetings-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  userId = checked(await admin.createUser({ email, password, email_confirm: true })).user.id;
  checked(await owner.auth.signInWithPassword({ email, password }));
  const event = checked(await owner.from("events").select("id").eq("owner_id", userId).single());
  await signIn(page, email, password);
  await importContacts(page);
  const guests = await verifySaved(event.id);
  await preview(page, guests);
  const desktop = await qaPage(browser, false);
  await signIn(desktop, email, password);
  await reviewDesktopFile(desktop);
  console.log("PASS desktop CSV, keyboard selection, number change and local draft restore");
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
