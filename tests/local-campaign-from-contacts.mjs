// Run tests/local-browser-qa.mjs with --campaign-review on the isolated 46321 stack.
// node --experimental-strip-types tests/local-campaign-from-contacts.mjs <qa-dir> [playwright-root] [--webkit]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { createCampaignReviewHandler } from "../supabase/functions/_shared/rsvp-campaign-review.ts";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";
import { localCampaignStack } from "./campaign-local-stack.mjs";

const [, , directory, packageRoot] = process.argv.filter((arg) => arg !== "--webkit");
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, db } = localCampaignStack(directory);
assert.equal(API_URL, "http://127.0.0.1:46321");
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium, webkit } = require("playwright");
const app = "http://127.0.0.1:8097";
const linkOrigin = "https://wedding.example.test";
const endpoint = API_URL + "/functions/v1/rsvp-campaign-review";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const button = (root, name) => root.getByRole("button", { name, exact: true });
const message = "היי $שם פרטי, נשמח לראותך! $קישור";
const contacts = [
  { first: "דנה", last: "לוי", phone: "+972501000451" },
  { first: "נועם", last: "שקד", phone: "+972501000452" },
];
let stage = "local setup";

function checked({ error, data }) {
  if (error) throw Error("Local fixture failed");
  return data;
}

async function localContext(browser, mobile, guest = false) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|46321)\/)/, (ws) => ws.close());
  await context.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin === app) return route.continue();
    if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
    if (
      guest &&
      pathname !== "/rest/v1/rpc/get_public_rsvp" &&
      pathname !== "/rest/v1/rpc/submit_public_rsvp_if_current"
    )
      return route.abort();
    return route.continue();
  });
  context.setDefaultTimeout(12000);
  return context;
}

async function importContacts(page, credentials, readRows) {
  stage = "owner sign-in";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(credentials.email);
  await page.locator('input[type="password"]').fill(credentials.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  stage = "VCF selection";
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByText("בחרו קובץ אחד או כמה קובצי אנשי קשר", { exact: true }).click(),
  ]);
  const vcf = contacts.flatMap(({ first, last, phone }) => [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "N:" + last + ";" + first + ";;;",
    "FN:משפחת " + last,
    "TEL;TYPE=CELL:" + phone.replace("+972", "0"),
    "END:VCARD",
  ]);
  await chooser.setFiles({
    name: "contacts.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from(vcf.join("\r\n")),
  });
  await dialog.getByRole("heading", { name: "משפחת לוי", exact: true }).waitFor();
  await dialog.getByLabel("כמות מוזמנים בקבוצה").fill("4");
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  await button(dialog, "סימון להזמנה (2)").click();
  stage = "personal greeting review";
  await button(dialog, "בדיקת שמות לפנייה").click();
  const names = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  for (const { first, last } of contacts)
    assert.equal(await names.getByLabel("שם לפנייה עבור משפחת " + last).inputValue(), first);
  await button(names, "החילו על הטיוטה").click();
  await names.waitFor({ state: "hidden" });
  assert.equal((await readRows()).length, 1, "Only the unrelated group should exist");
  stage = "batch save";
  await button(dialog, "שמור 2 מוזמנים שנבחרו").click();
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").click();
  const rows = await readRows();
  assert.equal(rows.length, 3);
  const recipients = contacts.map(({ first, last, phone }) => {
    const row = rows.find((item) => item.guest_name === "משפחת " + last);
    assert.equal(row.guest_phone, phone);
    return { first, phone, guestId: row.guest_id, name: row.guest_name };
  });
  assert.equal(rows.find((row) => row.guest_id === recipients[0].guestId).group_size, 4);
  return { recipients, dialog };
}

// Only pricing, consent and provider handoff are synthetic. Channel credentials
// never enter the browser. Each number is approved separately from importing it.
function bridge(scope, recipients, senderSource) {
  const { eventId, actorId } = scope;
  const capacityId = randomUUID();
  const senderId = randomUUID();
  const quoteId = randomUUID();
  const store = createCampaignStore(service, linkOrigin);
  const deliveries = new Map();
  const calls = [];
  const consents = recipients.map((r) => ({ guestId: r.guestId, consentedPhone: r.phone }));
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  execFileSync(
    "docker",
    ["exec", "-i", db, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"],
    {
      input: `insert into private.rsvp_campaign_capacity (id,event_id,granted,remaining) values ('${capacityId}','${eventId}',2,2);`,
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  const verifyScope = (request) => {
    assert.ok(request.actorId === actorId && request.eventId === eventId);
    assert.equal(request.draftVersion, scope.draftVersion);
    assert.equal(request.senderSource, senderSource);
  };
  const handler = createCampaignReviewHandler({
    allowedOrigin: app,
    auth: service.auth,
    store,
    pricing: {
      async quote(request) {
        verifyScope(request);
        assert.equal(request.template, message.replace("$שם פרטי", "$שם_פרטי"));
        assert.deepEqual([...request.guestIds].sort(), recipients.map((p) => p.guestId).sort());
        return {
          quoteId,
          senderId,
          capacityId,
          totalMinor: 123,
          currency: "ILS",
          expiresAtMs: Date.now() + 60000,
        };
      },
    },
    eligibility: {
      async verify(request) {
        verifyScope(request);
        assert.ok(request.quoteId === quoteId && request.senderId === senderId);
        return {
          quoteId,
          senderId,
          canSend: true,
          senderReady: true,
          templateAllowed: true,
          consents,
        };
      },
      async authorizedPhone(request) {
        verifyScope(request);
        assert.ok(request.quoteId === quoteId && request.senderId === senderId);
        return consents.find((p) => p.guestId === request.guestId)?.consentedPhone ?? null;
      },
    },
    transport: {
      concurrency: 2,
      timeoutMs: 8000,
      async submit(job) {
        const person = recipients.find((p) => p.phone === job.phone);
        assert.ok(person && !deliveries.has(person.guestId));
        assert.ok(
          job.senderSource === senderSource && job.senderId === senderId && job.quoteId === quoteId,
        );
        const prefix = message.replace("$שם פרטי", person.first).replace("$קישור", linkOrigin);
        assert.ok(job.body.startsWith(prefix));
        const path = job.body.slice(prefix.length);
        assert.ok(/^\/rsvp\/[A-Za-z0-9_-]{43}$/.test(path));
        const providerMessageId = "qa-" + randomUUID();
        deliveries.set(person.guestId, { path, providerMessageId });
        return { kind: "accepted", providerMessageId };
      },
    },
  });
  async function intercept(route) {
    const request = route.request();
    const method = request.method();
    const { origin, authorization, "content-type": content } = await request.allHeaders();
    const preflight = method === "OPTIONS";
    if (!preflight) calls.push(request.postDataJSON().action);
    const response = await handler(
      new Request(endpoint, {
        method,
        headers: preflight ? { origin } : { origin, authorization, "content-type": content },
        body: preflight ? undefined : request.postData(),
      }),
    );
    assert.ok(response.ok);
    const body = await response.text();
    assert.ok(!body.includes("/rsvp/") && !body.includes("providerMessageId"));
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body,
    });
  }
  const status = () => store.draftStatus(scope, quoteId);
  const markDelivered = () =>
    store.receiveStatuses(
      recipients.map((recipient, index) => ({
        senderId,
        providerMessageId: deliveries.get(recipient.guestId).providerMessageId,
        status: index ? "read" : "delivered",
      })),
    );
  return { deliveries, calls, intercept, markDelivered, status };
}

async function prepare(dialog, recipients, sender) {
  stage = "personal preview";
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await picker.waitFor();
  assert.equal(await picker.locator("option").count(), 2);
  await dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).fill(message);
  await dialog
    .getByRole("radio", {
      name:
        sender === "central" ? /מספר WhatsApp Business מרכזי/ : /מספר WhatsApp Business של הזוג/,
    })
    .check();
  for (const person of recipients) {
    await picker.selectOption(person.guestId);
    await dialog
      .locator("pre")
      .filter({
        hasText: message
          .replace("$שם פרטי", person.first)
          .replace("$קישור", "[קישור אישי ייווצר בעת שליחה]"),
      })
      .waitFor();
  }
  stage = "draft save";
  await button(dialog, "שמור טיוטה").click();
  await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
}

async function approve(dialog, qa, readRows) {
  stage = "offer and consent";
  const region = dialog.getByRole("region", { name: "עלות ואישור הקמפיין" });
  await button(region, "בדיקת עלות לכל הנמענים").click();
  await region.getByText("עלות כוללת ל־2 קבוצות", { exact: true }).waitFor();
  await region.getByText(/1\.23/).waitFor();
  assert.equal(qa.deliveries.size, 0);
  assert.ok((await readRows()).every((row) => !row.link_active));
  const confirm = button(region, "אישור הקמפיין");
  assert.ok(await confirm.isDisabled());
  await region.getByRole("checkbox", { name: /בדקתי את הנמענים/ }).check();
  stage = "batch handoff";
  await confirm.click();
  await region.getByText(/^האישור נקלט/).waitFor();
  assert.deepEqual(qa.calls, ["quote", "confirm"]);
  assert.equal(qa.deliveries.size, 2);
  assert.equal(new Set([...qa.deliveries.values()].map((d) => d.path)).size, 2);
  assert.equal((await qa.status()).counts.queued, 2);
}

async function verifyReplies(browser, recipients, qa, readRows, partial) {
  stage = "delivery callbacks";
  const before = await readRows();
  assert.equal(before.filter((r) => r.link_active).length, 2);
  assert.equal(await qa.markDelivered(), true);
  const status = await qa.status();
  assert.ok(status.counts.delivered === 1 && status.counts.read === 1);
  for (const [i, person] of recipients.entries()) {
    stage = "anonymous RSVP " + (i + 1);
    const guest = await localContext(browser, true, true);
    try {
      const page = await guest.newPage();
      // Follow only the validated path, never the synthetic HTTPS origin.
      await page.goto(app + qa.deliveries.get(person.guestId).path);
      await page.getByText(person.name, { exact: true }).waitFor();
      const save = button(page, "שמירת אישור הגעה");
      assert.ok(await save.isDisabled());
      if (!i) {
        await button(page, partial ? "חלקית" : "מגיעים").click();
        if (partial) await page.getByLabel("כמה מגיעים?").fill("1");
        await save.click();
        await page.getByText(/^נשמר: אישרו/).waitFor();
      }
    } finally {
      await guest.close();
    }
  }
  stage = "response isolation";
  const after = await readRows();
  assert.equal(after.length, 3);
  for (const row of before) {
    const current = after.find((entry) => entry.guest_id === row.guest_id);
    if (row.guest_id === recipients[0].guestId) {
      assert.equal(current.status, partial ? "partially_confirmed" : "confirmed");
      assert.equal(current.confirmed_count, partial ? 1 : 4);
    } else {
      assert.equal(current.status, row.status);
      assert.equal(current.confirmed_count, row.confirmed_count);
      assert.equal(current.responded_at, row.responded_at);
    }
  }
  assert.deepEqual(await qa.status(), status);
  return { answers: after, status };
}

async function seatConfirmed(page, person, count, mobile) {
  stage = "select confirmed guests in seating";
  await page.goto(app + "/seating");
  const summary = page.getByRole("region", { name: "התאמת הושבה לאישורי הגעה" });
  const unseated = (n) => summary.getByText(n + " אישרו הגעה וטרם שובצו", { exact: true });
  await unseated(count).waitFor();
  await button(page, "שולחן עגול").click();
  if (mobile) await button(page, "פתח פרטי השולחן ושיבוץ").click();
  stage = "assign confirmed places";
  await page.getByLabel("הצגת מועמדים לשיבוץ").selectOption("confirmed");
  await page
    .getByRole("combobox", { name: "קבוצת הזמנה", exact: true })
    .selectOption(person.guestId);
  const places = page.getByLabel("מספר אנשים מהקבוצה");
  assert.equal(await places.getAttribute("max"), String(count));
  await places.fill(String(count));
  await button(page, "שבצו לשולחן").click();
  if (mobile) await button(page.getByRole("dialog"), "סגור").click();
  await unseated(0).waitFor();
  stage = "save active seating layout";
  await button(page, "שמור סקיצה").click();
  await page.getByText("הסקיצה נשמרה בסביבת העבודה.", { exact: true }).waitFor();
}

async function reception(page, person, partial) {
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: person.name, exact: true }) });
  const arrivals = card.getByLabel("מספר אנשים שהגיעו");
  const amount = card.getByLabel("סכום מתנה");
  const method = card.getByLabel("אמצעי תשלום");
  async function findTable(arrived) {
    const enter = button(page, "מצב יום החתונה");
    await enter.or(search).first().waitFor();
    if (await enter.isVisible()) await enter.click();
    await search.fill("שולחן 999");
    await card.waitFor({ state: "hidden" });
    await search.fill("שולחן 1");
    await button(card, "הצגת שולחן 1 בסקיצה").waitFor();
    assert.equal(await page.getByRole("article").count(), 1);
    await card.getByText(partial ? "אישרו חלקית · 1 מתוך 4" : "אישרו · 4 מתוך 4").waitFor();
    await card.getByText(partial ? "1 מתוך 4 שובצו" : "4 מקומות לקבוצה").waitFor();
    await card.getByText(arrived + " מתוך 4 הגיעו").waitFor();
    await button(card, "הגעה חלקית / מתנה").click();
  }
  stage = "reception search by assigned table";
  await page.goto(app + "/guests");
  await findTable(0);
  stage = "partial arrival";
  await arrivals.fill("3");
  await button(card, "שמור הגעה חלקית").click();
  await card.getByText("3 מתוך 4 הגיעו").waitFor();
  stage = "cash gift";
  await amount.fill("318");
  await method.selectOption("מזומן");
  await button(card, "שמור מתנה").click();
  await page.getByText("318 ₪", { exact: true }).waitFor();
  stage = "reception reload";
  await page.reload();
  await findTable(3);
  assert.equal(await arrivals.inputValue(), "3");
  assert.equal(await amount.inputValue(), "318");
  assert.equal(await method.inputValue(), "מזומן");
}

async function run(browser, sender) {
  stage = "create local owner";
  const credentials = {
    email: "qa-vcf-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
  );
  let context;
  try {
    const owner = createClient(API_URL, ANON_KEY, options);
    checked(await owner.auth.signInWithPassword(credentials));
    const [{ event_id: eventId }] = checked(await owner.rpc("list_my_workspace_access"));
    const args = { _event_id: eventId };
    checked(
      await owner.rpc("create_workspace_guest", {
        ...args,
        _full_name: "קבוצה קיימת",
        _phone: "+972501000453",
      }),
    );
    const readRows = async () => checked(await owner.rpc("list_workspace_rsvps", args));
    const mobile = sender === "couple";
    context = await localContext(browser, mobile);
    const page = await context.newPage();
    const { recipients, dialog } = await importContacts(page, credentials, readRows);
    stage = "expanding the imported audience requires an explicit choice";
    const manual = dialog.getByRole("group", { name: /^קבוצות הזמנה שנבחרו/ });
    const expand = manual.getByRole("button", { name: /^הוספת כל התוצאות לבחירה/ });
    const warning = page.waitForEvent("dialog").then(async (prompt) => {
      await prompt.dismiss();
      assert.equal(prompt.type(), "confirm");
      assert.match(prompt.message(), /מחוץ לייבוא הנוכחי · 1/);
      assert.match(prompt.message(), /לאחר השינוי · 3/);
    });
    await Promise.all([warning, expand.click()]);
    assert.equal(await manual.getByRole("checkbox", { checked: true }).count(), 2);
    assert.ok(!(await manual.getByRole("checkbox", { name: /קבוצה קיימת/ }).isChecked()));
    await prepare(dialog, recipients, sender);
    const [saved] = checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args));
    assert.equal(saved.draft.selectionKind, "manual");
    assert.deepEqual(
      [...saved.draft.manualGuestIds].sort(),
      recipients.map((r) => r.guestId).sort(),
    );
    const qa = bridge(
      { eventId, actorId: user.id, draftVersion: saved.version },
      recipients,
      sender,
    );
    const failed = Promise.withResolvers();
    await page.route(endpoint, async (route) => {
      try {
        await qa.intercept(route);
      } catch {
        failed.reject(Error("Review failed"));
        await route.abort().catch(() => {});
      }
    });
    await Promise.race([approve(dialog, qa, readRows), failed.promise]);
    // Keep full confirmation on desktop. On mobile, more people arrive than confirmed.
    const partial = mobile;
    const { answers, status } = await verifyReplies(browser, recipients, qa, readRows, partial);
    const confirmed = partial ? 1 : 4;
    const [person] = recipients;
    await seatConfirmed(page, person, confirmed, mobile);
    const layouts = async () => checked(await owner.rpc("list_seating_layouts", args));
    const savedLayouts = await layouts();
    assert.equal(savedLayouts.length, 1);
    const [{ is_active, plan }] = savedLayouts;
    assert.equal(is_active, true);
    assert.equal(plan.assignments.length, 1);
    assert.equal(plan.assignments[0].guestId, person.guestId);
    assert.equal(plan.assignments[0].count, confirmed);
    assert.equal(plan.assignments[0].tableId, plan.tables[0].id);
    stage = "enable reception on disposable event";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
    );
    await reception(page, person, partial);
    stage = "verify persisted attendance, gift and unchanged seating, RSVP and campaign";
    const guests = checked(await owner.rpc("list_workspace_guests", args));
    const family = guests.find((guest) => guest.id === person.guestId);
    assert.equal(family.group_size, 4);
    assert.equal(family.arrived, true);
    assert.equal(family.arrived_count, 3);
    assert.equal(family.gift_amount, 318);
    assert.equal(family.payment_method, "מזומן");
    assert.deepEqual(await layouts(), savedLayouts);
    assert.deepEqual(await readRows(), answers);
    assert.deepEqual(await qa.status(), status);
    assert.deepEqual(qa.calls, ["quote", "confirm"]);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id));
    }
  }
  console.log(
    "PASS",
    sender,
    "VCF, one approval, two personal handoffs, public RSVP, seating, arrival and gift after reload",
  );
}

// Suppress browser errors, assertion diffs and transport bodies, which may contain raw links.
try {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    console.log("Local VCF campaign QA", browser.browserType().name(), browser.version());
    for (const sender of ["central", "couple"]) await run(browser, sender);
  } finally {
    await browser.close();
  }
} catch {
  console.error("FAIL local VCF campaign at", stage);
  process.exitCode = 1;
}
