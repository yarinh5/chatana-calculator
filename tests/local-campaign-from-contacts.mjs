// Load supabase/pending/rsvp-campaign-queue.sql only on the disposable local 46321 stack,
// then run tests/local-browser-qa.mjs with --campaign-review.
// node --experimental-strip-types tests/local-campaign-from-contacts.mjs <qa-dir> [playwright-root] [--webkit] [--picker | --family-first | --tables | --legacy-vcf | --large | --draft-recovery | --reminder | --late-reply | --template | --sender]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import writeExcelFile from "write-excel-file/browser";
import { createCampaignReviewHandler } from "../supabase/functions/_shared/rsvp-campaign-review.ts";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";
import { createWhatsAppTemplateTransport } from "../supabase/functions/_shared/rsvp-campaign-whatsapp.ts";
import { signedStatusCallback } from "./campaign-status-fixture.mjs";
import { localCampaignStack } from "./campaign-local-stack.mjs";

const [, , directory, packageRoot] = process.argv.filter(
  (arg) =>
    ![
      "--webkit",
      "--picker",
      "--family-first",
      "--tables",
      "--legacy-vcf",
      "--large",
      "--draft-recovery",
      "--reminder",
      "--late-reply",
      "--template",
      "--sender",
    ].includes(arg),
);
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
const reminderMode = process.argv.includes("--reminder");
const lateReply = process.argv.includes("--late-reply");
const templateMode = process.argv.includes("--template");
const senderMode = process.argv.includes("--sender");
const tables = process.argv.includes("--tables");
const devicePicker = process.argv.includes("--picker");
const familyFirst = process.argv.includes("--family-first");
const legacyVcf = process.argv.includes("--legacy-vcf");
const registryMode = templateMode || senderMode;
const reminderMessage = "היי $שם פרטי, נשמח לקבל את תשובתך כאן $קישור";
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

async function tableFiles() {
  const header = ["שם מלא", "\u200fשם פרטי", "Phone 1 - Label", "Phone 1 - Value", "נייד"];
  const rows = contacts.map(({ first, last, phone }, index) => [
    "משפחת " + last,
    first,
    index ? "\u2067פקס בבית\u2069" : "\u200eWork Fax",
    "03000123" + index,
    phone.replace("+972", "0"),
  ]);
  const workbook = await writeExcelFile([
    {
      sheet: "אנשי קשר",
      data: [header, rows[1]].map((row) => row.map((value) => ({ value, type: String }))),
    },
  ]).toBlob();
  return [
    {
      name: "first.csv",
      mimeType: "text/csv",
      buffer: Buffer.from([header, rows[0]].map((row) => row.join(",")).join("\r\n")),
    },
    {
      name: "second.xlsx",
      mimeType: workbook.type,
      buffer: Buffer.from(await workbook.arrayBuffer()),
    },
  ];
}

function displayName({ first, last }) {
  if (devicePicker) return first + " " + last;
  if (familyFirst) return last + " " + first;
  return "משפחת " + last;
}

async function chooseFiles(page, dialog) {
  stage = tables ? "RTL CSV and XLSX selection" : "VCF selection";
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dialog.getByText("בחרו קובץ אחד או כמה קובצי אנשי קשר", { exact: true }).click(),
  ]);
  if (familyFirst) {
    stage = "surname first with missing given name and corrected destination";
    await chooser.setFiles([
      {
        name: "contacts.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("Name,First Name,Last Name,Phone\nלוי דנה,,לוי,0501000451"),
      },
      {
        name: "phone.vcf",
        mimeType: "text/vcard",
        buffer: Buffer.from(
          "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:שקד נועם\r\nN:שקד;נועם;;;\r\nEND:VCARD",
        ),
      },
    ]);
    return;
  }
  const vcf = contacts.flatMap(({ first, last, phone }, index) => [
    "BEGIN:VCARD",
    legacyVcf ? "VERSION:2.1" : "VERSION:3.0",
    legacyVcf
      ? "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:" + last + "=3Bכהן;" + first + ";;;"
      : "N:" + last + ";" + first + ";;;",
    "FN:משפחת " + last,
    ...(legacyVcf && !index
      ? [
          "PHOTO;ENCODING=BASE64;JPEG:",
          ("A".repeat(76) + "\r\n").repeat(72000) + "QQ==",
          "NO",
          " TE;ENCODING=QUOTED-PRINTABLE:private=",
          "TEL:0501111111",
        ]
      : []),
    ...(legacyVcf ? ["TEL;PAGER:030123450"] : []),
    "TEL;TYPE=CELL:" + phone.replace("+972", "0"),
    "END:VCARD",
  ]);
  await chooser.setFiles(
    tables
      ? await tableFiles()
      : {
          name: "contacts.vcf",
          mimeType: "text/vcard",
          buffer: Buffer.from(vcf.join("\r\n")),
        },
  );
}

async function importContacts(page, credentials, readRows) {
  stage = "owner sign-in";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(credentials.email);
  await page.locator('input[type="password"]').fill(credentials.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (devicePicker) {
    // Stand in for the native chooser only. All review, saving and RSVP steps use the app.
    await page.addInitScript(
      (people) => {
        window.contactSelections = [];
        Object.defineProperty(navigator, "contacts", {
          value: {
            getProperties: async () => ["name", "tel", "icon"],
            select: async (fields, { multiple }) => {
              window.contactSelections.push({
                fields,
                multiple,
                active: navigator.userActivation.isActive,
              });
              return people;
            },
          },
        });
      },
      [
        ...contacts.map((person) => ({ name: [displayName(person)], tel: [person.phone] })),
        { name: ["לא נבחר"], tel: ["0501000454"] },
      ],
    );
  }
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const batches = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/rest/v1/rpc/import_workspace_contacts"
    ) {
      batches.push(
        request
          .postDataJSON()
          ._contacts.map(({ _full_name, _phone, _first_name }) => [
            _full_name,
            _phone,
            _first_name,
          ]),
      );
    }
  });
  if (devicePicker) {
    stage = "one user-initiated multi-select, no photos";
    const pick = button(dialog, "בחרו אנשי קשר מהמכשיר");
    await pick.waitFor();
    assert.deepEqual(await page.evaluate(() => window.contactSelections), []);
    await pick.click();
    assert.deepEqual(await page.evaluate(() => window.contactSelections), [
      { fields: ["name", "tel"], multiple: true, active: true },
    ]);
  } else await chooseFiles(page, dialog);
  await dialog.getByRole("heading", { name: displayName(contacts[0]), exact: true }).waitFor();
  stage = "select both imported contacts";
  await dialog.getByLabel("כמות מוזמנים בקבוצה").fill("4");
  if (devicePicker) {
    for (const person of contacts) {
      await dialog.getByRole("heading", { name: displayName(person), exact: true }).waitFor();
      await button(dialog, "להזמין").click();
    }
    await dialog.getByRole("heading", { name: "לא נבחר", exact: true }).waitFor();
    await button(dialog, "לא להזמין").click();
  }
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  if (familyFirst) {
    const field = dialog.getByLabel("השלמת מספר טלפון");
    await field.fill(contacts[1].phone);
    await field.press("Enter");
  }
  if (devicePicker)
    assert.equal(await dialog.getByLabel("החלטה עבור לא נבחר").inputValue(), "decline");
  else await button(dialog, "סימון להזמנה (2)").click();
  if (tables) {
    stage = "shifted CSV columns must not change the two selected recipients";
    await dialog.getByRole("tab", { name: "ייבוא", exact: true }).click();
    await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
      name: "private.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("שם,הערה,טלפון\nנוסף,כהן,0501000199,0501000100"),
    });
    const error = dialog.getByRole("alert").filter({ hasText: /רשומה 2.*עמודות/ });
    await error.waitFor();
    assert.doesNotMatch(await error.innerText(), /נוסף|כהן|0501000|private/);
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
    await dialog.getByText("2 בייבוא", { exact: true }).waitFor();
    for (const { last } of contacts)
      assert.equal(await dialog.getByLabel("החלטה עבור משפחת " + last).inputValue(), "invite");
  }
  stage = "personal greeting review";
  await button(dialog, "בדיקת שמות לפנייה").click();
  const names = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  for (const person of contacts) {
    const greeting = names.getByLabel("שם לפנייה עבור " + displayName(person));
    assert.equal(await greeting.inputValue(), familyFirst ? "" : person.first);
    if (familyFirst) await greeting.fill(person.first);
  }
  await button(names, "החילו על הטיוטה").click();
  await names.waitFor({ state: "hidden" });
  assert.equal((await readRows()).length, 1, "Only the unrelated group should exist");
  assert.equal(batches.length, 0);
  stage = "batch save";
  await button(dialog, "שמור 2 מוזמנים שנבחרו").click();
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").click();
  assert.deepEqual(batches, [
    contacts.map((person) => [displayName(person), person.phone, person.first]),
  ]);
  const rows = await readRows();
  assert.equal(rows.length, 3);
  const recipients = contacts.map((person) => {
    const { first, phone } = person;
    const row = rows.find((item) => item.guest_name === displayName(person));
    assert.equal(row.guest_phone, phone);
    return { first, phone, guestId: row.guest_id, name: row.guest_name };
  });
  assert.equal(rows.find((row) => row.guest_id === recipients[0].guestId).group_size, 4);
  return { recipients, dialog };
}

// Only pricing, consent and provider handoff are synthetic. Channel credentials
// never enter the browser. Each number is approved separately from importing it.
function bridge(scope, recipients, senderSource, source) {
  const { eventId, actorId } = scope;
  const template = source ? reminderMessage : message;
  const capacityId = randomUUID();
  const senderId = randomUUID();
  let quoteId = randomUUID();
  const store = createCampaignStore(service, linkOrigin);
  const routeIds =
    senderSource === "central"
      ? { accountId: "100", phoneNumberId: "101" }
      : { accountId: "200", phoneNumberId: "202" };
  const sender = { senderId, senderSource, ...routeIds };
  const accessToken = "qa-" + randomUUID();
  const callback = signedStatusCallback(store, senderId, routeIds);
  const registry = { ready: !registryMode, checks: 0, credentials: 0, sends: 0 };
  const deliveries = new Map();
  const calls = [];
  const consents = recipients.map((r) => ({ guestId: r.guestId, consentedPhone: r.phone }));
  const granted = recipients.length;
  stage = "seed local capacity for the simulated campaign provider";
  assert.ok(granted > 0);
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  execFileSync(
    "docker",
    ["exec", "-i", db, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"],
    {
      input: `insert into private.rsvp_campaign_capacity (id,event_id,granted,remaining) values ('${capacityId}','${eventId}',${granted},${granted});`,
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
        if (registryMode) quoteId = randomUUID();
        if (source) source.prices++;
        assert.equal(request.template, template.replace("$שם פרטי", "$שם_פרטי"));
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
      async canResolveLinks(request) {
        source.checks++;
        const expected = recipients.map(({ guestId }) => ({
          guestId,
          linkId: source.links?.get(guestId)?.id ?? source.id,
        }));
        const byGuest = (a, b) => a.guestId.localeCompare(b.guestId);
        assert.deepEqual(
          { ...request, links: [...request.links].sort(byGuest) },
          { eventId, links: expected.sort(byGuest) },
        );
        return source.available;
      },
      async resolveLink(request) {
        source.lookups++;
        if (source.links) {
          const link = source.links.get(request.guestId);
          assert.equal(request.eventId, eventId);
          assert.equal(request.linkId, link.id);
          return linkOrigin + link.path;
        }
        assert.deepEqual(request, { eventId, guestId: recipients[0].guestId, linkId: source.id });
        return linkOrigin + source.path;
      },
      async verify(request) {
        verifyScope(request);
        assert.ok(request.quoteId === quoteId && request.senderId === senderId);
        await source?.onVerify?.();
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
    transport: createWhatsAppTemplateTransport({
      concurrency: 2,
      timeoutMs: 8000,
      graphVersion: "v23.0",
      resolve(scope) {
        assert.deepEqual(scope, { senderId, senderSource, quoteId });
        registry.checks++;
        return {
          ...routeIds,
          status:
            templateMode && !registry.ready && senderSource === "central" ? "PENDING" : "APPROVED",
          name: source ? "qa_reminder" : "qa_invitation",
          language: "he",
          body: source
            ? "היי {{1}}, נשמח לקבל את תשובתך כאן {{2}}"
            : templateMode && !registry.ready && senderSource === "couple"
              ? "היי {{1}}, נוסח אחר {{2}}"
              : "היי {{1}}, נשמח לראותך! {{2}}",
          sourceTemplate: template.replace("$שם פרטי", "$שם_פרטי"),
          senderSource,
          senderId,
          quoteId,
        };
      },
      resolveRegistration(route) {
        assert.deepEqual(route, sender);
        if (senderMode && !registry.ready) return null;
        return {
          ...sender,
          readAccessToken() {
            registry.credentials++;
            return accessToken;
          },
        };
      },
      async send(request) {
        registry.sends++;
        assert.equal(
          request.url,
          "https://graph.facebook.com/v23.0/" + routeIds.phoneNumberId + "/messages",
        );
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "error");
        assert.equal(request.signal.aborted, false);
        assert.ok(request.headers.get("authorization") === "Bearer " + accessToken);
        const payload = await request.json();
        const person = recipients.find((p) => p.phone.slice(1) === payload.to);
        assert.ok(person && !deliveries.has(person.guestId));
        const [greeting, link] = payload.template.components[0].parameters;
        assert.ok(payload.to === person.phone.slice(1) && greeting.text === person.first);
        assert.ok(link.text.startsWith(linkOrigin));
        assert.equal(payload.template.name, source ? "qa_reminder" : "qa_invitation");
        assert.equal(payload.template.components[0].parameters.length, 2);
        const path = link.text.slice(linkOrigin.length);
        assert.ok(/^\/rsvp\/[A-Za-z0-9_-]{43}$/.test(path));
        const providerMessageId = "wamid." + randomUUID();
        const message_status = ["accepted", "held_for_quality_assessment", "paused"][
          deliveries.size % 3
        ];
        deliveries.set(person.guestId, { path, providerMessageId });
        return Response.json({
          messaging_product: "whatsapp",
          contacts: [{ input: payload.to, wa_id: payload.to }],
          messages: [{ id: providerMessageId, message_status }],
        });
      },
    }),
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
    const body = await response.text();
    if (!preflight && source?.changed && calls.at(-1) === "confirm") {
      stage = "late reply confirmation returned HTTP " + response.status;
      assert.equal(response.status, 409);
      assert.deepEqual(JSON.parse(body), { error: "campaign_offer_changed" });
    } else if (!preflight && !registry.ready && ["quote", "confirm"].includes(calls.at(-1))) {
      assert.equal(response.status, 409);
      assert.deepEqual(JSON.parse(body), {
        error: senderMode ? "campaign_sender_unavailable" : "campaign_template_unavailable",
      });
    } else if (
      !preflight &&
      source &&
      calls.at(-1) === "quote" &&
      (!source.available || source.reserved)
    ) {
      assert.equal(response.status, 409);
      assert.deepEqual(JSON.parse(body), {
        error: source.reserved ? "campaign_draft_reserved" : "campaign_links_unavailable",
      });
    } else assert.ok(response.ok);
    assert.ok(
      !body.includes("/rsvp/") &&
        !body.includes("providerMessageId") &&
        !body.includes(accessToken),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body,
    });
  }
  const status = () => store.draftStatus(scope, quoteId);
  const markDelivered = async (limit = recipients.length) => {
    const updates = recipients
      .slice(0, limit)
      .map((recipient, index) => [
        deliveries.get(recipient.guestId).providerMessageId,
        index ? "read" : "delivered",
        recipient.phone.slice(1),
      ]);
    return (await callback(updates)) === 200;
  };
  return { deliveries, calls, intercept, markDelivered, status, registry };
}

async function prepare(dialog, recipients, sender) {
  stage = "personal preview";
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await picker.waitFor();
  const ids = await picker.locator("option").evaluateAll((options) => options.map((o) => o.value));
  assert.deepEqual(ids.sort(), recipients.map((p) => p.guestId).sort());
  await dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).fill(message);
  await dialog
    .getByRole("radio", {
      name:
        sender === "central" ? /מספר WhatsApp Business מרכזי/ : /מספר WhatsApp Business של הזוג/,
    })
    .check();
  // Verify the boundaries between import batches and the last page in the browser.
  // The transport additionally checks every personalized greeting and link.
  for (const [index, person] of recipients.entries()) {
    if (index % 100 > 0 && index % 100 !== 99 && index !== recipients.length - 1) continue;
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

async function approve(dialog, qa, readRows, count = 2) {
  const region = dialog.getByRole("region", { name: "עלות ואישור הקמפיין" });
  if (registryMode) {
    stage = "no offer until the sender and WhatsApp template are available";
    await button(region, "בדיקת עלות לכל הנמענים").click();
    await region
      .getByRole("alert")
      .filter({
        hasText: senderMode
          ? "מספר ה־WhatsApp שבחרתם אינו זמין כרגע"
          : "אין תבנית WhatsApp מאושרת שתואמת לנוסח ולמספר שבחרתם.",
      })
      .waitFor();
    assert.deepEqual(qa.calls, ["quote"]);
    assert.ok(qa.registry.checks > 0);
    assert.equal(qa.registry.credentials, 0);
    assert.equal(qa.registry.sends, 0);
    assert.equal(qa.deliveries.size, 0);
    assert.equal(await region.getByText(/עלות כוללת|האישור נקלט/).count(), 0);
    assert.equal(await region.getByRole("checkbox").count(), 0);
    assert.equal(await button(region, "אישור הקמפיין").count(), 0);
    assert.equal(await qa.status(), null);
    assert.ok((await readRows()).every((r) => !r.link_active && !r.last_contact_at && !r.sent_at));
    qa.registry.ready = true;
  }
  stage = "offer and consent";
  await button(region, "בדיקת עלות לכל הנמענים").click();
  await region.getByText(`עלות כוללת ל־${count} קבוצות`, { exact: true }).waitFor();
  await region.getByText(/1\.23/).waitFor();
  assert.equal(qa.deliveries.size, 0);
  assert.ok((await readRows()).every((row) => !row.link_active));
  const confirm = button(region, "אישור הקמפיין");
  assert.ok(await confirm.isDisabled());
  await region.getByRole("checkbox", { name: /בדקתי את הנמענים/ }).check();
  if (registryMode) {
    stage = "sender or template withdrawn after offer, before confirmation";
    qa.registry.ready = false;
    await confirm.click();
    await region
      .getByRole("alert")
      .filter({
        hasText: senderMode ? "מספר ה־WhatsApp שבחרתם אינו זמין כרגע" : "התבנית כבר אינה זמינה",
      })
      .waitFor();
    assert.deepEqual(qa.calls, ["quote", "quote", "confirm"]);
    assert.equal(qa.registry.credentials, 0);
    assert.equal(qa.registry.sends, 0);
    assert.equal(await qa.status(), null);
    assert.ok((await readRows()).every((row) => !row.link_active));
    await button(region, "חזרה לבדיקת עלות").click();
    assert.equal(await region.getByRole("alert").count(), 0);
    assert.equal(await confirm.count(), 0);
    qa.registry.ready = true;
    await button(region, "בדיקת עלות לכל הנמענים").click();
    await region.getByText(`עלות כוללת ל־${count} קבוצות`, { exact: true }).waitFor();
    assert.ok(await confirm.isDisabled());
    const agree = region.getByRole("checkbox", { name: /בדקתי את הנמענים/ });
    assert.equal(await agree.isChecked(), false);
    await agree.check();
  }
  stage = "batch handoff";
  await confirm.click();
  await region.getByText(/^האישור נקלט/).waitFor({ timeout: count > 2 ? 120000 : 12000 });
  assert.deepEqual(
    qa.calls,
    registryMode ? ["quote", "quote", "confirm", "quote", "confirm"] : ["quote", "confirm"],
  );
  assert.equal(qa.deliveries.size, count);
  assert.equal(new Set([...qa.deliveries.values()].map((d) => d.path)).size, count);
  const status = await qa.status();
  assert.equal(status.counts.queued, count);
  assert.deepEqual(status.queuedBreakdown, { scheduled: 0, unconfirmed: 0, accepted: count });
  const progress = region.getByRole("progressbar", { name: "מסירה מאומתת כולל הודעות שנקראו" });
  assert.equal(await progress.getAttribute("max"), String(count));
  assert.equal(await progress.getAttribute("value"), "0");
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

async function sendReminder(page, person, qa, source, activeId) {
  const region = page.getByRole("region", { name: "עלות ואישור הקמפיין" });
  const price = button(region, "בדיקת עלות לכל הנמענים");
  const confirm = button(region, "אישור הקמפיין");
  stage = "no offer without original link availability";
  await price.click();
  await region.getByText(/^אין גישה לכל הקישורים/).waitFor();
  assert.deepEqual(
    [source.checks, source.prices, source.lookups, await confirm.count()],
    [1, 0, 0, 0],
  );
  stage = "approval required before resolving original link";
  source.available = true;
  await price.click();
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.deepEqual([source.checks, source.prices, source.lookups], [2, 1, 0]);
  await region.getByRole("checkbox", { name: /בדקתי את הנמענים/ }).check();
  stage = "one approved reminder with same link";
  await confirm.dblclick();
  await region.getByText(/^האישור נקלט/).waitFor();
  assert.equal(qa.deliveries.size, 1);
  assert.ok(qa.deliveries.get(person.guestId).path === source.path);
  assert.equal(await activeId(), source.id);
  assert.equal(await qa.markDelivered(), true);
  await button(region, "בדיקת מצב האישור").click();
  await region.getByText("1 מתוך 1 קבוצות", { exact: true }).waitFor();
  stage = "reloading a consumed version cannot produce another quote";
  source.reserved = true;
  await page.reload();
  await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
  await price.click();
  await region.getByText(/^גרסה זו כבר אושרה/).waitFor();
  assert.deepEqual(qa.calls, ["quote", "quote", "confirm", "status", "quote"]);
  assert.deepEqual(
    [source.checks, source.prices, source.lookups, qa.deliveries.size],
    [2, 1, 1, 1],
  );
  stage = "guest still answers on original invitation";
  await answerInvitation(page, person, source.path);
  await page.goto(app + "/rsvp");
  await page.getByText("2/3 קבוצות", { exact: true }).waitFor();
}

async function answerInvitation(page, person, path) {
  const guest = await localContext(page.context().browser(), true, true);
  try {
    const reply = await guest.newPage();
    await reply.goto(app + path);
    await reply.getByText(person.name, { exact: true }).waitFor();
    await button(reply, "מגיעים").click();
    await button(reply, "שמירת אישור הגעה").click();
    await reply.getByText(/^נשמר: אישרו/).waitFor();
  } finally {
    await guest.close();
  }
}

async function lateReminder(page, owner, args, recipients, original, sender, switchBridge) {
  stage = "prepare reminders for delivered groups only";
  assert.equal(await original.markDelivered(), true);
  const links = async () =>
    checked(await owner.rpc("list_workspace_rsvps_with_link_id", args))
      .map((r) => [r.guest_id, r.active_link_id])
      .sort();
  const before = await links();
  const current = new Map(before);
  const all = sender === "central";
  const selected = all ? recipients : [recipients[1]];
  const [answered, pending] = selected;
  const getLink = ({ guestId }) => ({
    id: current.get(guestId),
    path: original.deliveries.get(guestId).path,
  });
  await page.goto(app + "/rsvp");
  await button(page, "מעקב קמפיינים").click();
  await button(page, "פירוט לפי קבוצה").click();
  const details = page.getByRole("region", { name: "מסירה לפי קבוצה", exact: true });
  if (!all) await details.getByLabel("סינון לפי מצב מסירה").selectOption("read");
  await button(details, `הכנת תזכורת (${selected.length})`).click();
  await page.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).fill(reminderMessage);
  await button(page, "שמור טיוטה").click();
  await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
  const [saved] = checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args));
  assert.equal(saved.draft.selectionKind, "manual_awaiting_only");
  const region = page.getByRole("region", { name: "עלות ואישור הקמפיין" });
  const price = button(region, "בדיקת עלות לכל הנמענים");
  const approve = button(region, "אישור הקמפיין");
  const agree = region.getByRole("checkbox", { name: /בדקתי את הנמענים/ });
  const answer = () => answerInvitation(page, answered, getLink(answered).path);
  const source = {
    links: new Map(selected.map((p) => [p.guestId, getLink(p)])),
    available: true,
    changed: true,
    checks: 0,
    prices: 0,
    lookups: 0,
    onVerify: all ? undefined : answer,
  };
  const first = switchBridge(saved.version, selected, source);
  await price.click();
  await agree.check();
  stage = all ? "public reply after quote" : "public reply during verification";
  if (all) await answer();
  await approve.click();
  await region.getByRole("alert").filter({ hasText: "הצעת המחיר כבר אינה תקפה" }).waitFor();
  await page
    .getByText(`מתאימות כעת ${selected.length - 1} מתוך ${selected.length} קבוצות שבחרתם.`)
    .waitFor();
  assert.deepEqual(first.calls, ["quote", "confirm"]);
  assert.equal(await first.status(), null);
  assert.equal(source.lookups, all ? 0 : 1);
  assert.equal(first.registry.credentials, 0);
  assert.equal(first.registry.sends, 0);
  assert.deepEqual(await links(), before);
  await button(region, "חזרה לבדיקת עלות").click();
  assert.equal(await approve.count(), 0);
  if (pending) {
    stage = "new quote only for the remaining group and explicit fresh consent";
    const next = switchBridge(saved.version, [pending], {
      ...getLink(pending),
      available: true,
      checks: 0,
      prices: 0,
      lookups: 0,
    });
    await price.click();
    await region.getByText("עלות כוללת ל־1 קבוצות", { exact: true }).waitFor();
    assert.ok(!(await agree.isChecked()) && (await approve.isDisabled()));
    await agree.check();
    await approve.click();
    await region.getByText(/^האישור נקלט/).waitFor();
    assert.deepEqual([...next.deliveries.keys()], [pending.guestId]);
    assert.ok(next.deliveries.get(pending.guestId).path === getLink(pending).path);
  } else {
    assert.ok(await price.isDisabled());
    assert.equal(await agree.count(), 0);
  }
  assert.deepEqual(await links(), before);
  assert.deepEqual(checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args)), [saved]);
  console.log(
    "PASS",
    sender,
    all
      ? "late reply before confirmation, fresh consent for remaining group"
      : "last reply during confirmation blocks the entire reminder",
  );
}

async function checkCampaignResponses(page, owner, args, recipients, saved, partial) {
  stage = "campaign reply rate excludes the unrelated group";
  await page.goto(app + "/rsvp");
  await page.getByText("1/3 קבוצות", { exact: true }).waitFor();
  await button(page, "מעקב קמפיינים").click();
  await button(page, "פירוט לפי קבוצה").click();
  const details = page.getByRole("region", { name: "מסירה לפי קבוצה", exact: true });
  await details
    .getByText("השיבו 1 מתוך 2 קבוצות (50%)", { exact: true })
    .waitFor({ timeout: 5000 });
  const groups = details.locator("li");
  assert.equal(await groups.count(), 2);
  await groups
    .filter({ hasText: recipients[0].name })
    .getByText(partial ? "אישרו חלקית" : "אישרו", { exact: true })
    .waitFor();
  const pending = groups.filter({ hasText: recipients[1].name });
  await pending.getByText("נקראו", { exact: true }).waitFor();
  await pending.getByText("טרם השיבו", { exact: true }).waitFor();
  assert.ok(await details.evaluate((el) => el.scrollWidth <= el.clientWidth));
  stage = "independent delivery and response filters";
  const replies = details.getByLabel("סינון לפי מענה", { exact: true });
  const delivery = details.getByLabel("סינון לפי מצב מסירה", { exact: true });
  const reminder = button(details, "הכנת תזכורת (1)");
  await replies.selectOption("answered");
  assert.equal(await groups.count(), 1);
  assert.equal(await reminder.count(), 0);
  await delivery.selectOption("read");
  assert.equal(await groups.count(), 0);
  await replies.selectOption("awaiting");
  await pending.waitFor();
  assert.equal(await groups.count(), 1);
  stage = "reminder drafts select only delivered nonrespondents without replacing the saved plan";
  await reminder.click();
  const filter = page.getByLabel("סינון בתוך הבחירה הידנית");
  await filter.waitFor();
  assert.equal(await filter.inputValue(), "awaiting_only");
  stage = "reminder editor opens with its title in view";
  assert.ok(
    await page
      .getByRole("heading", { name: "טיוטת הודעה לאישורי הגעה", exact: true })
      .evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
      }),
  );
  const preview = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await preview.waitFor();
  assert.equal(await preview.locator("option").count(), 1);
  assert.equal(await preview.inputValue(), recipients[1].guestId);
  assert.deepEqual(checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args)), [saved]);
  if (reminderMode) return;
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "טען גרסה שמורה").click();
  await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
  assert.equal(await filter.inputValue(), "all");
  assert.equal(await preview.locator("option").count(), 2);
  await button(page, "סגירת הטיוטה").click();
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

// Cross the API row limit and interrupt the tenth batch *after* it commits.
// The browser must retain 900 receipts, replay 100 IDs and add the last three once.
async function largeImport(page, credentials, readRows) {
  const people = Array.from({ length: 1003 }, (_, i) => ({
    name: "משפחה " + i,
    phone: "+97250" + (1500000 + i),
    first:
      "אור" +
      String.fromCharCode(
        1488 + (i % 22),
        1488 + (Math.floor(i / 22) % 22),
        1488 + Math.floor(i / 484),
      ),
  }));
  const requests = [];
  let dropped = false;
  await page.route(API_URL + "/rest/v1/rpc/import_workspace_contacts*", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    requests.push(req.postDataJSON()._contacts);
    if (requests.length !== 10) return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    dropped = response.ok();
    await response.dispose();
    return route.abort("failed");
  });
  stage = "large import login";
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(credentials.email);
  await page.locator('input[type="password"]').fill(credentials.password);
  await button(page, "התחבר").click();
  const open = button(page, "ייבוא אנשי קשר מהטלפון");
  await open.click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  stage = "large local CSV and explicit selection";
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  // All contacts share the office fax. Only their mobile numbers should enter the audience.
  await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
    name: "selected.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Name,\u200fGiven Name,Phone 1 - Type,Phone 1 - Value,Phone\n" +
        people
          .map((p) => [p.name, p.first, "\u200eFax", "030001234", p.phone].join(","))
          .join("\n"),
    ),
  });
  await dialog.getByRole("heading", { name: people[0].name, exact: true }).waitFor();
  await tab("סקירה ושמירה").click();
  await button(dialog, "סימון להזמנה (1003)").click();
  assert.equal(requests.length, 0);
  stage = "simulate lost acknowledgement of batch 10";
  await button(dialog, "שמור 1003 מוזמנים שנבחרו").click();
  await dialog.getByRole("alert").filter({ hasText: "900" }).waitFor({ timeout: 60000 });
  assert.ok(dropped);
  assert.equal(requests.length, 10);
  const committed = await readRows();
  assert.equal(committed.length, 1001);
  const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
  assert.equal(await prepare.count(), 0);
  stage = "restore receipts after a page reload";
  const remaining = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("wb-contact-import-drafts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(Error("draft read"));
    });
    try {
      return await new Promise((resolve, reject) => {
        const query = db.transaction("drafts", "readonly").objectStore("drafts").getAll();
        query.onsuccess = () =>
          resolve(
            query.result.map((d) => [
              d.rows.length,
              d.receipts?.length,
              d.rows.filter((r) => r.request).length,
            ]),
          );
        query.onerror = () => reject(Error("draft count"));
      });
    } finally {
      db.close();
    }
  });
  console.log("Pending, verified, frozen", remaining);
  assert.deepEqual(remaining, [[103, 900, 100]]);
  stage = "reload after lost network reply";
  const t = Date.now();
  await page.reload();
  stage = "open import after reload";
  await open.waitFor();
  console.log(
    "Guest list ready in ms",
    Date.now() - t,
    "DOM size",
    await page.locator("*").count(),
  );
  stage = "bounded guest list and search beyond the first page";
  await page.getByText(/מוצגות 50 מתוך 1001 קבוצות/).waitFor();
  const more = button(page, "הצגת קבוצות נוספות (50)");
  await more.click();
  await page.getByText(/מוצגות 100 מתוך 1001 קבוצות/).waitFor();
  const search = page.getByPlaceholder("חיפוש לפי שם, טלפון או פרטי קבוצה...");
  // The RPC pages by random UUID. The guest list displays names in a different order.
  const shown = new Set(
    await page
      .getByText(/^משפחה \d+$/)
      .filter({ visible: true })
      .allTextContents(),
  );
  assert.ok(shown.size === 99 || shown.size === 100);
  const outside = committed.find(
    (row) => row.guest_name.startsWith("משפחה ") && !shown.has(row.guest_name),
  );
  assert.ok(outside);
  const target = page.getByText(outside.guest_name, { exact: true }).filter({ visible: true });
  assert.equal(await target.count(), 0);
  await search.fill(outside.guest_phone.replace("+97250", "050-"));
  await target.waitFor();
  assert.equal(await more.count(), 0);
  await search.fill("");
  await more.waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await open.click();
  stage = "resume local draft";
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  stage = "previous batches visible";
  await dialog.getByText(/900 קבוצות מהחלק הקודם/).waitFor();
  assert.equal(requests.length, 10);
  stage = "replay only pending requests and complete last batch";
  await button(dialog, "שמור 103 מוזמנים שנבחרו").click();
  await prepare.waitFor({ timeout: 30000 });
  assert.deepEqual(
    requests.map((r) => r.length),
    [...Array(11).fill(100), 3],
  );
  assert.deepEqual(requests[9], requests[10]);
  assert.equal(new Set(requests.flat().map((r) => r._request_id)).size, people.length);
  const rows = await readRows();
  assert.equal(rows.length, people.length + 1);
  assert.ok(rows.every((r) => !r.link_active && !r.last_contact_at && !r.last_reminder_at));
  const byPhone = new Map(rows.map((r) => [r.guest_phone, r]));
  const recipients = people.map((person) => {
    const row = byPhone.get(person.phone);
    assert.equal(row?.guest_name, person.name);
    return { ...person, guestId: row.guest_id };
  });
  stage = "campaign selection after reload";
  await prepare.click();
  await dialog.getByText(/נבחרו רק הקבוצות מהייבוא הנוכחי \(1003\)/).waitFor({ timeout: 30000 });
  console.log(
    "PASS 1003 selected, lost acknowledgement after 1000, 1003 unique guests and one prior group",
  );
  return { recipients, dialog };
}

async function recoverDraft(page, dialog, owner, args, recipients, readRows, mobile) {
  const readRpc = "get_workspace_rsvp_campaign_draft";
  const writeRpc = "save_workspace_rsvp_campaign_draft";
  const read = async () => checked(await owner.rpc(readRpc, args));
  const text = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  const ids = () => picker.locator("option").evaluateAll((rows) => rows.map((r) => r.value).sort());
  const save = button(dialog, "שמור טיוטה");
  const reload = button(dialog, "טען גרסה שמורה");
  const current = "בדיקת ייבוא $שם_פרטי $קישור";
  const everyone = recipients.map((p) => p.guestId).sort();
  const remoteText = "גרסה שנשמרה במכשיר אחר $קישור";
  const writeRequests = [];
  stage = "new imported selection";
  await picker.waitFor();
  await text.fill(current);
  assert.ok(await reload.isDisabled());
  assert.deepEqual(await ids(), everyone);
  assert.deepEqual(await read(), []);
  await page.route(API_URL + "/rest/v1/rpc/" + writeRpc + "*", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const submitted = route.request().postDataJSON();
    writeRequests.push(submitted._expected_version);
    if (!mobile) return route.continue();
    if (writeRequests.length === 2) {
      // A different editor commits the expected version and text, but not our audience.
      await owner.rpc(writeRpc, {
        ...submitted,
        _draft: { ...submitted._draft, manualGuestIds: [recipients[1].guestId] },
      });
      return route.abort("failed");
    }
    const response = await route.fetch();
    assert.ok(response.ok());
    await route.abort("failed");
  });
  if (mobile) {
    stage = "a lost first save response verifies the committed selection without a second write";
    await save.click();
    await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
    assert.deepEqual(await ids(), everyone);
    const [saved] = await read();
    assert.equal(saved.version, 1);
    assert.equal(saved.draft.template, current);
    assert.deepEqual([...saved.draft.manualGuestIds].sort(), everyone);
    assert.ok(await save.isDisabled());
    stage = "same version and text with different recipients cannot confirm a lost save";
    const changed = "שינוי נפרד $שם_פרטי $קישור";
    await text.fill(changed);
    await save.click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /לא ניתן לאמת את שמירת הטיוטה/ })
      .waitFor();
    assert.equal(await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).count(), 0);
    assert.equal(await text.inputValue(), changed);
    assert.deepEqual(await ids(), everyone);
    const [other] = await read();
    assert.equal(other.version, 2);
    assert.equal(other.draft.template, changed);
    assert.deepEqual(other.draft.manualGuestIds, [recipients[1].guestId]);
  } else {
    stage = "another session wins first save during import";
    // This group is newer than the list loaded when the import editor opened.
    const [{ id: partnerGroup }] = checked(
      await owner.rpc("create_workspace_guest", {
        ...args,
        _full_name: "קבוצה נוספת",
        _phone: "+972501000454",
      }),
    );
    const partner = {
      selectionKind: "manual",
      manualGuestIds: [partnerGroup],
      template: remoteText,
      senderSource: "couple",
      side: "משותף",
      category: "",
      venueName: "",
      weddingDate: "",
      coupleNames: "",
    };
    const [created] = checked(
      await owner.rpc(writeRpc, { ...args, _draft: partner, _expected_version: null }),
    );
    assert.equal(created.version, 1);
    const conflict = page.waitForResponse(
      (res) => res.url().endsWith("/rpc/" + writeRpc) && res.status() === 409,
    );
    await Promise.all([conflict, save.click()]);
    await page
      .getByText(/הטיוטה השתנתה/)
      .first()
      .waitFor();
    assert.equal(await text.inputValue(), current);
    assert.deepEqual(await ids(), everyone);
    stage = "reload available on first save conflict";
    assert.ok(await reload.isEnabled());
    const confirmReload = async (agree) => {
      const prompt = page.waitForEvent("dialog").then(async (d) => {
        const label = d.message();
        if (agree) await d.accept();
        else await d.dismiss();
        assert.match(label, /נמענים/);
      });
      await Promise.all([prompt, reload.click()]);
    };
    stage = "cancel keeps local text and recipients";
    await confirmReload(false);
    assert.equal(await text.inputValue(), current);
    assert.deepEqual(await ids(), everyone);
    stage = "missing remote draft never falls back to the whole event";
    await page.route(
      API_URL + "/rest/v1/rpc/" + readRpc + "*",
      (route) => route.fulfill({ json: [], headers: { "access-control-allow-origin": app } }),
      { times: 1 },
    );
    await confirmReload(true);
    await dialog
      .getByRole("alert")
      .filter({ hasText: /לא הצלחנו לטעון את הגרסה השמורה/ })
      .waitFor();
    assert.equal(await text.inputValue(), current);
    assert.deepEqual(await ids(), everyone);
    stage = "explicit retry loads exactly the saved audience";
    await confirmReload(true);
    await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
    await picker.waitFor();
    assert.equal(await text.inputValue(), remoteText);
    assert.deepEqual(await ids(), [partnerGroup]);
    assert.equal((await read())[0].version, 1);
  }
  assert.deepEqual(writeRequests, mobile ? [null, 1] : [null]);
  assert.ok(
    (await readRows()).every((row) => !row.link_active && !row.last_contact_at && !row.sent_at),
  );
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  console.log(
    "PASS",
    mobile
      ? "mobile lost save, exact and mismatched audience"
      : "desktop competing first save, cancel and retry",
    "one save request per action, no links",
  );
}

async function run(browser, sender, large = false) {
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
    const readRows = async () => {
      const result = [];
      do {
        const page = await owner
          .rpc("list_workspace_rsvps", args, { count: "exact" })
          .order("guest_id")
          .range(result.length, result.length + 499);
        const rows = checked(page);
        assert.ok(rows.length && Number.isInteger(page.count));
        result.push(...rows);
        if (result.length === page.count) break;
        assert.ok(result.length < page.count);
      } while (true);
      assert.equal(new Set(result.map((row) => row.guest_id)).size, result.length);
      return result;
    };
    const mobile = sender === "couple";
    context = await localContext(browser, mobile);
    const page = await context.newPage();
    const { recipients, dialog } = await (large ? largeImport : importContacts)(
      page,
      credentials,
      readRows,
    );
    if (process.argv.includes("--draft-recovery")) {
      return await recoverDraft(page, dialog, owner, args, recipients, readRows, mobile);
    }
    stage = "expanding the imported audience requires an explicit choice";
    const manual = dialog.getByRole("group", { name: /^קבוצות הזמנה שנבחרו/ });
    const expand = manual.getByRole("button", { name: /^הוספת כל התוצאות לבחירה/ });
    const warning = page.waitForEvent("dialog").then(async (prompt) => {
      await prompt.dismiss();
      assert.equal(prompt.type(), "confirm");
      assert.match(prompt.message(), /מחוץ לייבוא הנוכחי · 1/);
      assert.ok(prompt.message().includes("לאחר השינוי · " + (recipients.length + 1)));
    });
    await Promise.all([warning, expand.click()]);
    if (!large) {
      assert.equal(await manual.getByRole("checkbox", { checked: true }).count(), 2);
      assert.ok(!(await manual.getByRole("checkbox", { name: /קבוצה קיימת/ }).isChecked()));
    }
    await prepare(dialog, recipients, sender);
    const [saved] = checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args));
    assert.equal(saved.draft.selectionKind, "manual");
    assert.deepEqual(
      [...saved.draft.manualGuestIds].sort(),
      recipients.map((r) => r.guestId).sort(),
    );
    let qa = bridge({ eventId, actorId: user.id, draftVersion: saved.version }, recipients, sender);
    const failed = Promise.withResolvers();
    await page.route(endpoint, async (route) => {
      try {
        await qa.intercept(route);
      } catch {
        failed.reject(Error("Review failed"));
        await route.abort().catch(() => {});
      }
    });
    await Promise.race([approve(dialog, qa, readRows, recipients.length), failed.promise]);
    if (registryMode) {
      assert.equal(qa.registry.credentials, recipients.length);
      assert.equal(qa.registry.sends, recipients.length);
      assert.deepEqual(checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args)), [
        saved,
      ]);
      console.log(
        "PASS",
        sender,
        senderMode ? "disconnected number" : "unavailable template",
        "blocked before offer and allocation, same draft approved once after recovery",
      );
      return;
    }
    if (large) {
      stage = "large approval durable links";
      const after = await readRows();
      const ids = new Set(recipients.map((r) => r.guestId));
      assert.equal(after.length, ids.size + 1);
      assert.ok(after.every((row) => row.link_active === ids.has(row.guest_id)));
      stage = "confirmed receipts across 1003 groups without another approval";
      const approval = dialog.getByRole("region", { name: "עלות ואישור הקמפיין" });
      for (const delivered of [1002, 1003]) {
        // In the second receipt batch the first 1,002 are duplicates.
        assert.equal(await qa.markDelivered(delivered), true);
        await button(approval, "בדיקת מצב האישור").click();
        await approval.getByText(delivered + " מתוך 1003 קבוצות", { exact: true }).waitFor();
        const bar = approval.getByRole("progressbar", { name: "מסירה מאומתת כולל הודעות שנקראו" });
        assert.equal(await bar.getAttribute("value"), String(delivered));
        const current = await qa.status();
        assert.equal(current.counts.read, delivered - 1);
        assert.equal(current.counts.delivered, 1);
        assert.equal(current.queuedBreakdown.accepted, 1003 - delivered);
        assert.equal(qa.deliveries.size, 1003);
      }
      assert.deepEqual(qa.calls, ["quote", "confirm", "status", "status"]);
      stage = "one breakdown for the entire approved audience, including groups after row 1000";
      await page.goto(app + "/rsvp");
      await button(page, "מעקב קמפיינים").click();
      const history = page.getByRole("region", { name: "מעקב קמפיינים" });
      await button(history, "פירוט לפי קבוצה").click();
      const details = history.getByRole("region", { name: "מסירה לפי קבוצה" });
      await details.getByText("מוצגות 1–25 מתוך 1003", { exact: true }).waitFor();
      await details.getByText("השיבו 0 מתוך 1003 קבוצות (0%)", { exact: true }).waitFor();
      await button(details, "הכנת תזכורת (1003)").waitFor();
      assert.equal(await details.locator("li").count(), 25);
      await button(details, "הבא").click();
      await details.getByText("מוצגות 26–50 מתוך 1003", { exact: true }).waitFor();
      const lookup = details.getByLabel("חיפוש קבוצת הזמנה", { exact: true });
      await lookup.fill(recipients[1002].name);
      await details.getByText(recipients[1002].name, { exact: true }).waitFor();
      await button(details, "הכנת תזכורת (1)").waitFor();
      await details.locator("li").getByText("נקראו", { exact: true }).waitFor();
      assert.equal(await details.locator("li").count(), 1);
      await lookup.fill("");
      await details.getByLabel("סינון לפי מצב מסירה").selectOption("delivered");
      await details.getByText(recipients[0].name, { exact: true }).waitFor();
      assert.equal(await details.locator("li").count(), 1);
      assert.ok(await details.evaluate((el) => el.scrollWidth <= el.clientWidth));
      assert.deepEqual(qa.calls, [
        "quote",
        "confirm",
        "status",
        "status",
        "history",
        "deliveryDetails",
      ]);
      assert.equal(qa.deliveries.size, 1003);
      console.log(
        "PASS one delivery lookup for 1003 groups, local pagination, search beyond 1000 and receipt filtering",
      );
      console.log(
        "PASS",
        sender,
        "one local approval, 1003 unique personalized handoffs and links, excluded prior guest, 1002 then 1003 confirmed deliveries after duplicate receipts",
      );
      return;
    }
    if (lateReply) {
      await Promise.race([
        lateReminder(page, owner, args, recipients, qa, sender, (draftVersion, people, source) => {
          qa = bridge({ eventId, actorId: user.id, draftVersion }, people, sender, source);
          return qa;
        }),
        failed.promise,
      ]);
      return;
    }
    // Keep full confirmation on desktop. On mobile, more people arrive than confirmed.
    const partial = mobile;
    const { answers, status } = await verifyReplies(browser, recipients, qa, readRows, partial);
    await Promise.race([
      checkCampaignResponses(page, owner, args, recipients, saved, partial),
      failed.promise,
    ]);
    if (reminderMode) {
      stage = "save a new reminder draft version";
      const person = recipients[1];
      const path = qa.deliveries.get(person.guestId).path;
      await page.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).fill(reminderMessage);
      await button(page, "שמור טיוטה").click();
      await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
      const [next] = checked(await owner.rpc("get_workspace_rsvp_campaign_draft", args));
      assert.ok(next.version > saved.version);
      assert.equal(next.draft.selectionKind, "manual_awaiting_only");
      assert.deepEqual(next.draft.manualGuestIds, [person.guestId]);
      const activeId = async () =>
        checked(await owner.rpc("list_workspace_rsvps_with_link_id", args)).find(
          (r) => r.guest_id === person.guestId,
        ).active_link_id;
      const source = {
        id: await activeId(),
        path,
        available: false,
        checks: 0,
        prices: 0,
        lookups: 0,
      };
      assert.ok(source.id);
      qa = bridge(
        { eventId, actorId: user.id, draftVersion: next.version },
        [person],
        sender,
        source,
      );
      await Promise.race([sendReminder(page, person, qa, source, activeId), failed.promise]);
      console.log(
        "PASS",
        sender,
        "one reminder on original link, no pricing for unavailable links or reused version, second RSVP",
      );
      return;
    }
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
    assert.deepEqual(qa.calls, ["quote", "confirm", "history", "deliveryDetails"]);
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
    devicePicker
      ? "simulated multi-select picker,"
      : familyFirst
        ? "surname-first CSV and corrected vCard,"
        : tables
          ? "RTL CSV + XLSX,"
          : legacyVcf
            ? "VCF 2.1 with photos,"
            : "VCF,",
    "one approval, two personal handoffs, public RSVP, seating, arrival and gift after reload",
  );
}

// Suppress browser errors, assertion diffs and transport bodies, which may contain raw links.
try {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    console.log("Local campaign QA", browser.browserType().name(), browser.version());
    if (process.argv.includes("--large"))
      await run(browser, process.argv.includes("--webkit") ? "couple" : "central", true);
    else for (const sender of ["central", "couple"]) await run(browser, sender);
  } finally {
    await browser.close();
  }
} catch (e) {
  console.error(
    "FAIL local campaign at",
    stage,
    e?.name,
    e?.stack?.match(/local-campaign-from-contacts\.mjs:\d+/)?.[0],
  );
  process.exitCode = 1;
}
