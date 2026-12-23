// Start tests/local-browser-qa.mjs with --campaign-review first, then run:
// node --experimental-strip-types tests/local-campaign-review.mjs <wedding-os-qa directory> [Playwright package root]
// To check the regular build path, omit the server switch and append --without-provider to this test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

import { createCampaignReviewHandler } from "../supabase/functions/_shared/rsvp-campaign-review.ts";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";

const [, , directory, packageRoot] = process.argv;
const withoutProvider = process.argv.includes("--without-provider");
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
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const anon = createClient(API_URL, ANON_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");

// Requires the pending local campaign queue SQL. Only the review function is routed
// in-process. Browser Auth, RPCs and the handler's store use real loopback services.
const publicOrigin = "https://wedding.example.test";
const endpoint = API_URL + "/functions/v1/rsvp-campaign-review";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const original = "שלום $שם_פרטי, נשמח לראותך! $קישור";
const changed = "היי $שם_פרטי, מצפים לפגוש אותך! $קישור";

function sql(statement) {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_wedding-os-qa",
      "psql",
      "-X",
      "-qAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    { input: statement, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  ).trim();
}
function checked({ error, data }, action) {
  if (error)
    throw Error(
      "Local review fixture failed at " + action + " (" + (error.code ?? "unknown") + ")",
    );
  return data;
}
async function seed(userId, credentials) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  const { id: eventId } = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "owner event",
  );
  const people = [
    { name: "נטע", fullName: "משפחת שקד", phone: "+972501000401" },
    { name: "עדי", fullName: "משפחת גפן", phone: "+972501000402" },
  ];
  const rows = checked(
    await owner.rpc("import_workspace_contacts", {
      _event_id: eventId,
      _contacts: people.map((person) => ({
        _event_id: eventId,
        _request_id: randomUUID(),
        _full_name: person.fullName,
        _first_name: person.name,
        _phone: person.phone,
        _group_size: 2,
      })),
    }),
    "seed contacts",
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.outcome === "created" && row.imported_guest_id);
    people[row.input_index].guestId = row.imported_guest_id;
  }
  const [saved] = checked(
    await owner.rpc("save_workspace_rsvp_campaign_draft", {
      _event_id: eventId,
      _expected_version: null,
      _draft: {
        selectionKind: "all",
        category: "",
        side: "משותף",
        manualGuestIds: [],
        senderSource: "couple",
        template: original,
        coupleNames: "",
        venueName: "",
        weddingDate: "",
      },
    }),
    "save draft",
  );
  const capacityId = randomUUID();
  sql(
    "insert into private.rsvp_campaign_capacity(id,event_id,granted,remaining) values ('" +
      capacityId +
      "','" +
      eventId +
      "',2,2)",
  );
  return { userId, eventId, people, capacityId, version: saved.version, owner };
}

function reviewFixture({ userId, eventId, people, capacityId, version, owner }, mobile) {
  const senderId = randomUUID();
  const calls = [];
  const accepted = [];
  const offers = new Map();
  const allowed = (request) =>
    request.eventId === eventId &&
    request.actorId === userId &&
    request.senderSource === "couple" &&
    request.guestIds.length === people.length &&
    people.every((person) => request.guestIds.includes(person.guestId)) &&
    ((request.template === original && request.draftVersion === version) ||
      (mobile && request.template === changed && request.draftVersion === version + 1));
  const handler = createCampaignReviewHandler({
    allowedOrigin: app,
    auth: service.auth,
    store: createCampaignStore(service, publicOrigin),
    pricing: {
      async quote(request) {
        if (!allowed(request)) throw Error("Unknown synthetic audience");
        const quoteId = randomUUID();
        offers.set(quoteId, request.draftVersion);
        return {
          quoteId,
          senderId,
          capacityId,
          totalMinor: 123,
          currency: "ILS",
          expiresAtMs: Date.now() + 180000,
        };
      },
    },
    eligibility: {
      async verify(request) {
        if (
          !allowed(request) ||
          offers.get(request.quoteId) !== request.draftVersion ||
          request.senderId !== senderId ||
          request.totalMinor !== 123 ||
          request.currency !== "ILS"
        )
          throw Error("Unexpected approval");
        return {
          quoteId: request.quoteId,
          senderId,
          canSend: true,
          senderReady: true,
          templateAllowed: true,
          consents: people.map((p) => ({ guestId: p.guestId, consentedPhone: p.phone })).reverse(),
        };
      },
    },
    async acceptMessages(messages) {
      // Validate only synthetic groups. Never transmit or log the personal links.
      const seen = new Set();
      const tokens = new Set();
      for (const m of messages) {
        const person = people.find((p) => p.guestId === m.guestId);
        if (!person || m.senderId !== senderId || m.phone !== person.phone)
          throw Error("Wrong destination");
        const prefix = (mobile ? changed : original)
          .replace("$שם_פרטי", person.name)
          .replace("$קישור", publicOrigin + "/rsvp/");
        const token = m.body.slice(prefix.length);
        if (!m.body.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/.test(token))
          throw Error("Wrong personal message");
        const { error, data } = await anon.rpc("get_public_rsvp", { _token: token });
        if (
          error ||
          data?.length !== 1 ||
          data[0].link_status !== "active" ||
          data[0].guest_name !== person.fullName
        )
          throw Error("Misrouted public link");
        seen.add(m.guestId);
        tokens.add(token);
      }
      accepted.push(messages.length === 2 && seen.size === 2 && tokens.size === 2);
    },
  });

  const privateValues = [
    SERVICE_ROLE_KEY,
    capacityId,
    senderId,
    "/rsvp/",
    "$קישור",
    ...people.flatMap((p) => [p.guestId, p.phone, p.fullName, p.name]),
  ];
  function metadataOnly(data) {
    const text = JSON.stringify(data);
    assert.ok(
      !privateValues.some((value) => text.includes(value)),
      "Private review data crossed the browser boundary",
    );
    assert.ok(
      !/"(token|guestId|guestIds|phone|targets|messages|claims|queue|body|template|variables|consents)"\s*:/iu.test(
        text,
      ),
      "Unexpected review fields",
    );
    assert.ok(!text.includes("["), "Review must not expose recipient lists");
  }

  async function routeReview(route) {
    const request = route.request();
    const headers = await request.allHeaders();
    if (request.method() === "OPTIONS") {
      const preflight = await handler(
        new Request(request.url(), { method: "OPTIONS", headers: { origin: headers.origin } }),
      );
      return route.fulfill({
        status: preflight.status,
        headers: Object.fromEntries(preflight.headers),
      });
    }
    assert.ok(
      request.method() === "POST" &&
        headers.origin === app &&
        headers.authorization?.startsWith("Bearer "),
    );
    const payload = request.postDataJSON();
    metadataOnly(payload);
    const { action } = payload;
    const extra = { quote: "previewDigest", confirm: "approval", status: "quoteId" }[action];
    assert.ok(
      extra &&
        Object.keys(payload).length === 4 &&
        Object.hasOwn(payload, extra) &&
        payload.eventId === eventId &&
        Number.isSafeInteger(payload.draftVersion),
      "Invalid review request scope",
    );
    if (action === "confirm") {
      const ack = payload.approval;
      assert.ok(
        ack.confirmed === true &&
          ack.recipientCount === 2 &&
          ack.totalMinor === 123 &&
          ack.currency === "ILS" &&
          offers.get(ack.quoteId) === payload.draftVersion &&
          Object.keys(ack).length === 5,
        "Incorrect confirmation",
      );
    }
    calls.push(action);
    // Change a greeting without changing the number of groups or the draft
    // version. The request must be rejected before asking for a price.
    const stale = action === "quote" && !mobile && calls.length === 1;
    const rename = async (name) =>
      checked(
        await owner.rpc("set_workspace_guest_recipient_name", {
          _event_id: eventId,
          _guest_id: people[0].guestId,
          _expected_phone: people[0].phone,
          _first_name: name,
        }),
        "edit greeting",
      );
    if (stale) await rename("לירז");
    const response = await handler(
      new Request(request.url(), {
        method: "POST",
        body: request.postData(),
        headers: {
          origin: headers.origin,
          authorization: headers.authorization,
          "content-type": headers["content-type"],
        },
      }),
    );
    const data = await response.json();
    metadataOnly(data);
    if (stale) {
      assert.equal(response.status, 409);
      assert.equal(offers.size, 0);
      await rename(people[0].name);
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        json: data,
      });
    }
    assert.equal(response.status, 200, "Local campaign handler rejected " + action);
    if (action === "quote") {
      const offer = data.offer;
      assert.ok(
        offer.recipientCount === 2 &&
          offer.totalMinor === 123 &&
          offer.currency === "ILS" &&
          offer.senderSource === "couple",
      );
    } else {
      assert.ok(data.status?.claimed && data.status.recipients === 2 && data.status.attempts === 2);
    }
    // Lose just the successful POST response. Status must reconcile it without resubmitting.
    if (mobile && action === "confirm") return route.abort("failed");
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      json: data,
    });
  }

  function verifyQueue(confirmed) {
    const counts = sql(
      "select " +
        "(select remaining from private.rsvp_campaign_capacity where id='" +
        capacityId +
        "'), " +
        "(select count(*) from private.rsvp_campaign_batches where capacity_id='" +
        capacityId +
        "'), " +
        "(select count(*) from public.guest_rsvp_links l join public.guests g on g.id=l.guest_id where g.event_id='" +
        eventId +
        "'), " +
        "(select count(*) from private.rsvp_campaign_attempts a join private.rsvp_campaign_runs r on r.id=a.campaign_id where r.event_id='" +
        eventId +
        "')",
    );
    assert.equal(counts, confirmed ? "0|1|2|2" : "2|0|0|0");
    assert.deepEqual(accepted, confirmed ? [true] : []);
  }
  return { calls, routeReview, verifyQueue };
}

async function exercise(page, credentials, mobile, fixture) {
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(credentials.email);
    await page.locator('input[type="password"]').fill(credentials.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
  await page.goto(app + "/rsvp");
  await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  const region = page.getByRole("region", { name: "עלות ואישור הקמפיין" });
  const price = button(region, "בדיקת עלות לכל הנמענים");
  const confirm = button(region, "אישור הקמפיין");
  const checkbox = region.getByRole("checkbox", { name: /בדקתי את הנמענים/ });
  if (withoutProvider) {
    await region.getByText("הצעת מחיר עדיין אינה זמינה").waitFor();
    assert.equal(await price.count(), 0);
    assert.equal(await checkbox.count(), 0);
    assert.equal(await confirm.count(), 0);
    assert.ok(await region.evaluate((el) => el.clientWidth >= el.scrollWidth));
    fixture.verifyQueue(false);
    assert.deepEqual(fixture.calls, []);
    return;
  }
  if (!mobile) {
    await price.click();
    assert.match(await region.getByRole("alert").innerText(), /לא התקבלה הצעת מחיר/);
    assert.equal(await confirm.count(), 0);
    fixture.verifyQueue(false);
  }
  const quote = async () => {
    await price.click();
    await region.getByText(/1\.23/).first().waitFor();
    await region.getByText("עלות כוללת ל־2 קבוצות", { exact: true }).waitFor();
    await checkbox.waitFor();
    assert.ok(!(await checkbox.isChecked()) && (await confirm.isDisabled()));
    assert.ok(await region.evaluate((el) => el.scrollWidth <= el.clientWidth), "Review overflow");
    fixture.verifyQueue(false);
  };
  await quote();
  const expected = mobile ? ["quote"] : ["quote", "quote"];
  if (mobile) {
    await checkbox.check();
    const refreshed = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname.endsWith("/rpc/list_workspace_guest_recipient_names") &&
        r.request().method() === "POST",
    );
    await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    await refreshed;
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.ok(
      (await checkbox.isVisible()) && (await checkbox.isChecked()),
      "Unchanged refresh must preserve the offer and acknowledgement",
    );
    await page.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).fill(changed);
    await page.getByText("יש שינויי תכנון שלא נשמרו.").waitFor();
    assert.ok(
      !(await price.isVisible()) || (await price.isDisabled()),
      "Unsaved draft must not allow a quote",
    );
    assert.ok(
      !(await confirm.isVisible()) || (await confirm.isDisabled()),
      "Stale approval still enabled",
    );
    await button(page, "שמור טיוטה").click();
    await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
    await quote();
    expected.push("quote");
  }
  assert.deepEqual(fixture.calls, expected);
  await checkbox.check();
  if (mobile) {
    await confirm.click();
    const lookup = button(region, "בדיקת מצב האישור");
    await lookup.waitFor();
    assert.equal(fixture.calls.filter((action) => action === "confirm").length, 1);
    fixture.verifyQueue(true);
    await lookup.click();
    expected.push("confirm", "status");
  } else {
    await confirm.dblclick();
    expected.push("confirm");
  }
  const result = region.getByRole("status");
  await result.getByText(/^האישור נקלט/).waitFor();
  await result.getByText(/קבוצות שאושרו 2/).waitFor();
  assert.deepEqual(fixture.calls, expected);
  fixture.verifyQueue(true);
  assert.ok(
    await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Horizontal overflow",
  );
}

async function run(browser, mobile) {
  const credentials = {
    email: "qa-review-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create user",
  );
  let context;
  try {
    const fixture = reviewFixture(await seed(user.id, credentials), mobile);
    context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return url.origin === app || url.origin === API_URL ? route.continue() : route.abort();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    const failedRoute = Promise.withResolvers();
    await page.route(endpoint, async (route) => {
      try {
        await fixture.routeReview(route);
      } catch (error) {
        // Never forward a raw request, response or auth failure into the test logs.
        const status =
          error?.code === "ERR_ASSERTION" && typeof error.actual === "number" ? error.actual : null;
        failedRoute.reject(
          Error("Local review boundary check failed" + (status ? " (HTTP " + status + ")" : "")),
        );
        await route.abort("failed");
      }
    });
    await Promise.race([exercise(page, credentials, mobile, fixture), failedRoute.promise]);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "remove user");
    }
  }
}
const browser = await chromium.launch();
try {
  await run(browser, true);
  await run(browser, false);
} finally {
  await browser.close();
}
console.log(
  withoutProvider
    ? "PASS mobile and desktop unavailable pricing without review requests"
    : "PASS mobile and desktop saved campaign review, stale recipient, quote invalidation, explicit approval, dropped response and one claim",
);
