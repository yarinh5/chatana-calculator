// Start tests/local-browser-qa.mjs with --campaign-review first, then run:
// node --experimental-strip-types tests/local-campaign-review.mjs <wedding-os-qa directory> [Playwright package root]
// To check the regular build path, omit the server switch and append --without-provider to this test.
// With --campaign-review, --timing-only runs just the two timing and recipient-change scenarios.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { localCampaignStack } from "./campaign-local-stack.mjs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

import { createCampaignReviewHandler } from "../supabase/functions/_shared/rsvp-campaign-review.ts";
import { createCampaignStore } from "../supabase/functions/_shared/rsvp-campaign-store.ts";

const [, , directory, packageRoot] = process.argv;
const withoutProvider = process.argv.includes("--without-provider");
const timingOnly = process.argv.includes("--timing-only");
const recoveryOnly = process.argv.includes("--recovery-only");
if (recoveryOnly && (timingOnly || withoutProvider))
  throw Error("Recovery requires local review mode");
if (timingOnly && withoutProvider) throw Error("Timing checks require local review mode");
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY, db } = localCampaignStack(directory);
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const anon = createClient(API_URL, ANON_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium, webkit } = require("playwright");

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
      db,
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
async function seed(userId, credentials, scheduled) {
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
  // Tomorrow at noon UTC is outside the repeated or skipped Israeli wall hours.
  const scheduledAtMs = scheduled ? new Date().setUTCHours(36, 0, 0, 0) : null;
  const plannedSendLocal = scheduled
    ? new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Jerusalem",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
        .format(scheduledAtMs)
        .replace(" ", "T")
    : "";
  const draft = {
    selectionKind: "all",
    category: "",
    side: "משותף",
    manualGuestIds: [],
    senderSource: "couple",
    template: original,
    coupleNames: "",
    venueName: "",
    weddingDate: "",
    plannedSendLocal,
  };
  const [saved] = checked(
    await owner.rpc("save_workspace_rsvp_campaign_draft", {
      _event_id: eventId,
      _expected_version: null,
      _draft: draft,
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
  return {
    userId,
    eventId,
    people,
    capacityId,
    version: saved.version,
    owner,
    scheduledAtMs,
    draft,
  };
}

function reviewFixture(
  { userId, eventId, people, capacityId, version, owner, scheduledAtMs, draft },
  mobile,
  missingAck,
  dateReview,
) {
  const scheduled = scheduledAtMs !== null;
  const senderId = randomUUID();
  const calls = [];
  const accepted = new Map();
  // Only the simulated recipient gets the invitation from the outgoing message.
  let recipientToken;
  let submissions = 0;
  let priceRequests = 0;
  let interruptedQuote;
  const offers = new Map();
  let approvedQuoteId;
  let approvedCampaignId;
  let delayedAction;
  let cancelled = false;
  let receipts = false;
  const allowed = (request) =>
    request.eventId === eventId &&
    request.actorId === userId &&
    (!scheduled || request.scheduledAtMs === scheduledAtMs) &&
    request.senderSource === "couple" &&
    request.guestIds.length === people.length &&
    people.every((person) => request.guestIds.includes(person.guestId)) &&
    ((request.template === original && request.draftVersion === version) ||
      (dateReview &&
        request.template === "ניפגש ב־$תאריך_החתונה! $קישור" &&
        request.draftVersion === version + 1) ||
      (mobile && request.template === changed && request.draftVersion === version + 1));
  const store = createCampaignStore(service, publicOrigin);
  const handler = createCampaignReviewHandler({
    allowedOrigin: app,
    auth: service.auth,
    store,
    pricing: {
      async quote(request, signal) {
        priceRequests++;
        assert.ok(!("eventWeddingDate" in request), "The workspace date is internal review data");
        if (!allowed(request)) throw Error("Unknown synthetic audience");
        const quoteId = randomUUID();
        if (interruptedQuote) {
          // The request ends, but the pricing adapter still returns valid terms.
          interruptedQuote.abort();
          assert.equal(signal?.aborted, true);
        }
        offers.set(quoteId, request.draftVersion);
        return {
          quoteId,
          senderId,
          capacityId,
          totalMinor: 123,
          currency: "ILS",
          expiresAtMs: (scheduledAtMs ?? Date.now()) + 180000,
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
        approvedCampaignId = request.campaignId;
        return {
          quoteId: request.quoteId,
          senderId,
          canSend: true,
          senderReady: true,
          templateAllowed: true,
          consents: people.map((p) => ({ guestId: p.guestId, consentedPhone: p.phone })).reverse(),
        };
      },
      async authorizedPhone(request) {
        if (
          request.actorId !== userId ||
          request.eventId !== eventId ||
          !approvedCampaignId ||
          request.campaignId !== approvedCampaignId ||
          request.quoteId !== approvedQuoteId ||
          offers.get(request.quoteId) !== request.draftVersion ||
          request.senderId !== senderId ||
          request.senderSource !== "couple"
        )
          return null;
        return people.find((person) => person.guestId === request.guestId)?.phone ?? null;
      },
    },
    transport: {
      concurrency: 2,
      timeoutMs: 8000,
      async submit(m) {
        submissions += 1;
        const person = people.find((p) => p.phone === m.phone);
        if (
          !person ||
          m.senderId !== senderId ||
          m.senderSource !== "couple" ||
          !offers.has(m.quoteId) ||
          m.attemptKey !== JSON.stringify([eventId, JSON.parse(m.attemptKey)[1], person.guestId, 1])
        )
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
          data[0].guest_name !== person.fullName ||
          accepted.has(person.guestId)
        )
          throw Error("Misrouted or repeated public link");
        const providerMessageId = "qa-provider-" + randomUUID();
        accepted.set(person.guestId, providerMessageId);
        if (person === people[1] && !missingAck) recipientToken = token;
        if (missingAck && person === people[0]) throw Error("Lost provider acknowledgement");
        return { kind: "accepted", providerMessageId };
      },
    },
  });

  const privateValues = [
    SERVICE_ROLE_KEY,
    capacityId,
    senderId,
    "qa-provider-",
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

  function checkStatus(status) {
    assert.ok(status?.recipients === 2 && status.attempts === 2);
    assert.equal(status.claimed, !scheduled);
    assert.equal(status.cancelled, cancelled);
    assert.equal(status.counts.queued, cancelled || receipts ? 0 : 2);
    assert.equal(status.counts.cancelled, cancelled ? 2 : 0);
    assert.deepEqual(status.queuedBreakdown, {
      scheduled: scheduled && !cancelled ? 2 : 0,
      unconfirmed: missingAck ? 1 : 0,
      accepted: scheduled || receipts ? 0 : missingAck ? 1 : 2,
    });
    if (receipts) {
      assert.equal(status.counts.read, 1);
      assert.equal(status.counts.delivered, mobile ? 1 : 0);
      assert.equal(status.counts.failed, mobile ? 0 : 1);
    }
    if (scheduled) assert.equal(status.scheduledAtMs, scheduledAtMs);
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
    assert.ok(payload.eventId === eventId);
    if (action === "history" || action === "previousInvitations") {
      assert.equal(Object.keys(payload).length, 2);
    } else {
      const extra = {
        quote: "previewDigest",
        confirm: "approval",
        status: "quoteId",
        cancel: "quoteId",
        deliveryDetails: "quoteId",
      }[action];
      assert.ok(
        extra &&
          Object.keys(payload).length === 4 &&
          Object.hasOwn(payload, extra) &&
          Number.isSafeInteger(payload.draftVersion),
        "Invalid review request scope",
      );
    }
    if (action === "cancel" || action === "status" || action === "deliveryDetails") {
      assert.ok(
        payload.quoteId === approvedQuoteId && payload.draftVersion === offers.get(approvedQuoteId),
      );
    }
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
      approvedQuoteId = ack.quoteId;
    }
    calls.push(action);
    // Change a greeting without changing the number of groups or the draft
    // version. The request must be rejected before asking for a price.
    const stale = action === "quote" && (!mobile || dateReview) && !scheduled && calls.length === 1;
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
    if (stale && !dateReview) await rename("לירז");
    const response = await handler(
      new Request(request.url(), {
        method: "POST",
        signal: action === "quote" ? interruptedQuote?.signal : undefined,
        body: request.postData(),
        headers: {
          origin: headers.origin,
          authorization: headers.authorization,
          "content-type": headers["content-type"],
        },
      }),
    );
    const data = await response.json();
    if (action === "quote" && interruptedQuote) {
      assert.equal(interruptedQuote.signal.aborted, true);
      interruptedQuote = undefined;
      assert.equal(response.status, 409);
      assert.deepEqual(data, { error: "campaign_review_unavailable" });
      assert.equal(offers.size, 1, "The pricing adapter returned terms");
      assert.equal(
        sql(`select count(*) from private.rsvp_campaign_offers where event_id='${eventId}'`),
        "0",
      );
      verifyQueue(false);
      console.log(
        "PASS request interrupted during pricing saved no offer, link, claim or quota debit",
      );
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        json: data,
      });
    }
    // Simulate a response that stays open after the real handler has committed.
    // Returning without fulfilling leaves this request pending until the app aborts it.
    if (action === delayedAction) {
      assert.equal(response.status, 200);
      delayedAction = undefined;
      if (action === "cancel") cancelled = true;
      await request.frame().page().clock.fastForward(16_000);
      return;
    }
    if (action === "deliveryDetails") {
      assert.ok(scheduled ? !cancelled : receipts);
      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(data), ["details"]);
      assert.equal(data.details.length, people.length);
      // A requested breakdown may include the current group ID, never a name, number,
      // bearer link or provider ID. Check the mapping independently of row order.
      for (const [index, { guestId }] of people.entries()) {
        assert.deepEqual(
          data.details.find((row) => row.guestId === guestId),
          {
            guestId,
            state: scheduled ? "scheduled" : index === 1 ? "read" : mobile ? "delivered" : "failed",
            attempt: 1,
            ...(scheduled && index === 1 ? { needsReview: true } : {}),
          },
        );
      }
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        json: data,
      });
    }
    if (action === "previousInvitations") {
      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(data), ["excludedGuestIds"]);
      assert.deepEqual(
        data.excludedGuestIds,
        (scheduled ? [] : mobile ? people : people.slice(1)).map((p) => p.guestId).sort(),
      );
      // Lose the first response on mobile. Do not silently fall back to manual contact data.
      if (mobile && calls.filter((call) => call === action).length === 1)
        return route.abort("failed");
      return route.fulfill({
        status: 200,
        headers: Object.fromEntries(response.headers),
        json: data,
      });
    }
    if (action === "history") {
      // Only the top-level history array is allowed. No recipient arrays in its records.
      assert.ok(
        Object.keys(data).length === 1 && Array.isArray(data.history) && data.history.length === 1,
      );
      const [row] = data.history;
      metadataOnly(row);
      assert.ok(
        Object.keys(row).length === 5 &&
          row.quoteId === approvedQuoteId &&
          row.draftVersion === offers.get(approvedQuoteId) &&
          row.senderSource === "couple",
      );
      checkStatus(row.status);
    } else {
      metadataOnly(data);
    }
    if (stale) {
      assert.equal(response.status, 409);
      assert.equal(priceRequests, 0);
      assert.equal(offers.size, 0);
      if (!dateReview) await rename(people[0].name);
      return route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        json: data,
      });
    }
    if (action === "confirm" && missingAck) {
      assert.equal(response.status, 502);
      assert.deepEqual(data, { error: "campaign_review_unavailable" });
      return route.fulfill({
        status: 502,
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
    } else if (action !== "history") {
      if (action === "cancel") cancelled = true;
      checkStatus(data.status);
    }
    // Lose just the successful POST response. Status must reconcile it without resubmitting.
    if (mobile && (scheduled ? action === "cancel" : action === "confirm"))
      return route.abort("failed");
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
    if (!confirmed) assert.equal(counts, "2|0|0|0");
    else if (scheduled) assert.equal(counts, cancelled ? "2|1|0|2" : "0|1|0|2");
    else assert.equal(counts, "0|1|2|2");
    const bound = Number(
      sql(
        `select count(*) from private.rsvp_campaign_attempts a join private.rsvp_campaign_runs r on r.id=a.campaign_id where r.event_id='${eventId}' and a.provider_id is not null`,
      ),
    );
    assert.equal(accepted.size, confirmed && !scheduled ? people.length : 0);
    assert.equal(submissions, accepted.size, "No duplicate or unexpected delivery attempts");
    assert.equal(bound, accepted.size - (confirmed && missingAck ? 1 : 0));
  }
  async function editDraft() {
    checked(
      await owner.rpc("save_workspace_rsvp_campaign_draft", {
        _event_id: eventId,
        _expected_version: version,
        _draft: { ...draft, template: changed },
      }),
      "edit approved draft",
    );
  }
  async function recordReceipts() {
    const campaignId = sql(
      `select campaign_id from private.rsvp_campaign_batches where quote_id='${approvedQuoteId}'`,
    );
    const queue = await store.load(eventId, campaignId);
    const first = queue.jobs.find((job) => job.guestId === people[0].guestId);
    assert.equal(first.providerMessageId, accepted.get(first.guestId));
    assert.equal(
      await store.receiveStatuses([
        {
          senderId,
          providerMessageId: first.providerMessageId,
          status: mobile ? "delivered" : "failed",
        },
        { senderId, providerMessageId: accepted.get(people[1].guestId), status: "read" },
      ]),
      true,
    );
    receipts = true;
  }
  async function changePhone() {
    checked(
      await owner.rpc("update_workspace_guest_details", {
        _guest_id: people[1].guestId,
        _phone: "+972501000499",
        _side: "משותף",
      }),
      "change destination after scheduling",
    );
  }
  async function replyFromGuest(browser) {
    assert.ok(receipts && recipientToken);
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      serviceWorkers: "block",
      reducedMotion: "reduce",
    });
    let submissions = 0;
    let step = "opening the invitation";
    try {
      await context.route("**/*", (route) => {
        const request = route.request();
        const { origin, pathname } = new URL(request.url());
        if (origin === app) return route.continue();
        if (
          origin !== API_URL ||
          !["/rest/v1/rpc/get_public_rsvp", "/rest/v1/rpc/submit_public_rsvp_if_current"].includes(
            pathname,
          )
        )
          return route.abort();
        if (request.method() === "POST" && pathname.endsWith("/submit_public_rsvp_if_current"))
          submissions++;
        return route.continue();
      });
      await context.routeWebSocket("**/*", (ws) => ws.close());
      const guest = await context.newPage();
      guest.setDefaultTimeout(9000);
      await guest.goto(app + "/rsvp/" + recipientToken);
      await guest.getByText(people[1].fullName, { exact: true }).waitFor();
      assert.equal(await guest.getByText(people[0].fullName).count(), 0);
      step = "saving a partial reply";
      await button(guest, "חלקית").click();
      await guest.getByRole("spinbutton").fill("1");
      await button(guest, "שמירת אישור הגעה").click();
      await guest.getByText(/^נשמר: אישרו חלקית/).waitFor();
      assert.equal(submissions, 1);
      step = "checking browser storage";
      assert.ok(
        await guest.evaluate(() => {
          const token = location.pathname.split("/").pop();
          return (
            token &&
            ![localStorage, sessionStorage].some((area) => JSON.stringify(area).includes(token))
          );
        }),
      );
    } catch {
      // Playwright errors can include the personal URL.
      throw Error("Public campaign RSVP failed while " + step);
    } finally {
      recipientToken = undefined;
      await context.close();
    }
    const { jobs } = await store.load(eventId, approvedCampaignId);
    assert.equal(jobs.find((job) => job.guestId === people[1].guestId)?.status, "read");
    assert.equal(
      jobs.find((job) => job.guestId === people[0].guestId)?.status,
      mobile ? "delivered" : "failed",
    );
  }
  return {
    calls,
    get priceRequests() {
      return priceRequests;
    },
    replyFromGuest,
    async recordLateReply() {
      checked(
        await owner.rpc("set_guest_rsvp_state", {
          _guest_id: people[0].guestId,
          _status: "declined",
          _confirmed_count: 0,
        }),
        "record a late reply while switching to a reminder",
      );
    },
    routeReview,
    delay(action) {
      assert.equal(delayedAction, undefined);
      delayedAction = action;
    },
    interruptQuote() {
      interruptedQuote = new AbortController();
    },
    verifyQueue,
    scheduled,
    editDraft,
    recordReceipts,
    changePhone,
    missingAck,
  };
}

async function checkDelivery(root, received, expected) {
  const progress = root.getByRole("progressbar", { name: "מסירה מאומתת כולל הודעות שנקראו" });
  await progress.waitFor();
  assert.equal(await progress.getAttribute("max"), "2");
  assert.equal(await progress.getAttribute("value"), String(received));
  const states = root.locator('dl[aria-label="מצב ההודעה האחרונה לכל קבוצה"]');
  assert.equal(await states.locator("dt").count(), Object.keys(expected).length);
  for (const [name, count] of Object.entries(expected)) {
    const row = states.locator("div").filter({ hasText: name });
    assert.equal(await row.locator("dd").innerText(), String(count));
  }
}

async function checkDeliveryDetails(region, fixture, mobile, expected) {
  const article = region.getByRole("article");
  const open = button(article, "פירוט לפי קבוצה");
  const details = article.getByRole("region", { name: "מסירה לפי קבוצה", exact: true });
  const groups = details.locator("li");

  // Real receipts have just arrived. The breakdown must not silently contradict
  // the still-open summary that only showed two provider acknowledgements.
  await open.click();
  await region.getByRole("alert").waitFor();
  assert.equal(await groups.count(), 0);
  expected.push("deliveryDetails");
  assert.deepEqual(fixture.calls, expected);
  await button(region, "רענון מצב").click();
  await region
    .getByText(mobile ? "כל ההודעות נמסרו" : "חלק מההודעות נכשלו", { exact: true })
    .waitFor();
  await checkDelivery(
    region,
    mobile ? 2 : 1,
    mobile ? { נקראו: 1, "נמסרו ללא אישור קריאה": 1 } : { נקראו: 1, נכשלו: 1 },
  );
  await details.waitFor({ state: "hidden" });
  assert.equal(await region.getByRole("alert").count(), 0);
  expected.push("history");
  assert.deepEqual(fixture.calls, expected);

  await open.click();
  const first = groups.filter({ hasText: "משפחת שקד" });
  const second = groups.filter({ hasText: "משפחת גפן" });
  await first.getByText(mobile ? "נמסרו ללא אישור קריאה" : "נכשלו", { exact: true }).waitFor();
  await second.getByText("נקראו", { exact: true }).waitFor();
  await button(details, mobile ? "הכנת תזכורת (2)" : "הכנת תזכורת (1)").waitFor();
  assert.equal(await groups.count(), 2);
  assert.ok(!/50100040|qa-provider-|\/rsvp\/|\$קישור/.test(await details.innerText()));
  assert.ok(await region.evaluate((el) => el.scrollWidth <= el.clientWidth), "Details overflow");

  const search = details.getByLabel("חיפוש קבוצת הזמנה", { exact: true });
  const filter = details.getByLabel("סינון לפי מצב מסירה", { exact: true });
  await search.fill("שקד");
  await second.waitFor({ state: "hidden" });
  await first.waitFor();
  await filter.selectOption("read");
  await first.waitFor({ state: "hidden" });
  assert.equal(await groups.count(), 0);
  await search.fill("");
  await second.waitFor();
  assert.equal(await groups.count(), 1);
  await filter.selectOption(mobile ? "delivered" : "failed");
  await first.waitFor();
  assert.equal(await groups.count(), 1);
  assert.equal(await button(details, "הכנת תזכורת (1)").count(), mobile ? 1 : 0);
  await filter.selectOption("all");
  await second.waitFor();
  assert.equal(await groups.count(), 2);
  await button(article, "סגירת הפירוט").click();
  await details.waitFor({ state: "hidden" });
  expected.push("deliveryDetails");
  assert.deepEqual(fixture.calls, expected, "Filtering and closing must stay local");
  fixture.verifyQueue(true);
}

async function checkHistory(page, fixture, mobile) {
  const expected = [...fixture.calls];
  const region = page.getByRole("region", { name: "מעקב קמפיינים" });
  const cancel = button(region, "ביטול תזמון");
  const openHistory = async (label) => {
    await page.reload();
    const open = button(page, "מעקב קמפיינים");
    await open.waitFor();
    assert.deepEqual(fixture.calls, expected, "History must be requested explicitly");
    await open.click();
    await region.getByText(label, { exact: true }).waitFor();
    expected.push("history");
    assert.deepEqual(fixture.calls, expected);
    assert.ok(await region.evaluate((el) => el.scrollWidth <= el.clientWidth), "History overflow");
    fixture.verifyQueue(true);
  };
  if (!fixture.scheduled) {
    await openHistory(fixture.missingAck ? "ממתין לאימות מהספק" : "הביצוע התחיל");
    assert.equal(await cancel.count(), 0);
    if (fixture.missingAck) {
      await checkDelivery(region, 0, { "התקבלו אצל הספק": 1, "ללא אישור מהספק": 1 });
      await region.getByText(/כדי למנוע כפילות/).waitFor();
    } else {
      await checkDelivery(region, 0, { "התקבלו אצל הספק": 2 });
      await fixture.recordReceipts();
      await checkDeliveryDetails(region, fixture, mobile, expected);
    }
    return;
  }

  await openHistory("ממתין לביצוע");
  await checkDelivery(region, 0, { "ממתינות לביצוע": 2 });
  await fixture.changePhone();
  // Both jobs are still scheduled, but the old history no longer agrees with the audience.
  const openDetails = button(region, "פירוט לפי קבוצה");
  const details = region.getByRole("region", { name: "מסירה לפי קבוצה", exact: true });
  const groups = details.locator("li");
  await openDetails.click();
  await region
    .getByRole("alert")
    .filter({ hasText: /מצב המסירה השתנה/ })
    .waitFor();
  assert.equal(await groups.count(), 0);
  expected.push("deliveryDetails");
  assert.deepEqual(fixture.calls, expected);
  await button(region, "רענון מצב").click();
  await region.getByText("הביצוע חסום", { exact: true }).waitFor();
  await region.getByText(/פרטי נמען, קישור או תשובה להזמנה השתנו/).waitFor();
  assert.ok(
    await region.evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Blocked history overflow",
  );
  assert.doesNotMatch(await region.innerText(), /501000499/);
  expected.push("history");
  await checkDelivery(region, 0, { "ממתינות לביצוע": 2 });
  await openDetails.click();
  expected.push("deliveryDetails");
  const unchanged = groups.filter({ hasText: "משפחת שקד" });
  const affected = groups.filter({ hasText: "משפחת גפן" });
  await affected.getByText("נדרשת בדיקה", { exact: true }).waitFor();
  await unchanged.waitFor();
  assert.equal(await groups.count(), 2);
  assert.equal(await unchanged.getByText("נדרשת בדיקה", { exact: true }).count(), 0);
  assert.doesNotMatch(await details.innerText(), /5010004|qa-provider-|\/rsvp\/|\$קישור/);
  assert.ok(
    await region.evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Review flag overflow",
  );
  const filter = details.getByLabel("סינון לפי מצב מסירה", { exact: true });
  assert.match(await filter.locator('option[value="needsReview"]').textContent(), /\(1\)/);
  await filter.selectOption("needsReview");
  await unchanged.waitFor({ state: "hidden" });
  await affected.waitFor();
  assert.equal(await groups.count(), 1);
  await checkDelivery(region, 0, { "ממתינות לביצוע": 2 });
  await filter.selectOption("scheduled");
  await unchanged.waitFor();
  assert.equal(await groups.count(), 2);
  await button(region, "סגירת הפירוט").click();
  await details.waitFor({ state: "hidden" });
  assert.deepEqual(fixture.calls, expected);
  fixture.verifyQueue(true);
  if (!mobile) {
    await fixture.editDraft();
    await openHistory("הביצוע חסום");
    await region.getByText(/הטיוטה השתנתה/).waitFor();
  }
  await cancel.click();
  const confirm = button(page, "אישור ביטול");
  await confirm.waitFor();
  assert.deepEqual(fixture.calls, expected, "Cancellation must require confirmation");
  fixture.verifyQueue(true);
  await confirm.click();
  if (mobile) {
    await region
      .getByRole("alert")
      .filter({ hasText: /לא ניתן לאמת את הביטול/ })
      .waitFor();
    assert.equal(await region.getByText("בוטל", { exact: true }).count(), 0);
  } else {
    await region.getByText("בוטל", { exact: true }).waitFor();
  }
  expected.push("cancel");
  assert.deepEqual(fixture.calls, expected);
  assert.equal(await cancel.count(), 0);
  fixture.verifyQueue(true);

  const refreshed = page.waitForResponse(
    (r) =>
      r.url() === endpoint &&
      r.request().method() === "POST" &&
      r.request().postDataJSON().action === "history",
  );
  await button(region, "רענון מצב").click();
  await refreshed;
  expected.push("history");
  await region.getByText("בוטל", { exact: true }).waitFor();
  assert.deepEqual(fixture.calls, expected);
  await openHistory("בוטל");
  await checkDelivery(region, 0, { בוטלו: 2 });
  assert.equal(await cancel.count(), 0);
}

async function checkRecovery(page, region, fixture, mobile) {
  const lookup = button(region, "בדיקת מצב האישור");
  const confirm = button(region, "אישור הקמפיין");
  const price = button(region, "בדיקת עלות לכל הנמענים");
  const history = page.getByRole("region", { name: "מעקב קמפיינים" });
  const refresh = button(history, "רענון מצב");
  const expectText = (root, text) => root.getByText(text).waitFor({ timeout: 5000 });
  // Hold only the estimate, before the local adapter. Playwright's route handler
  // reconstructs a Request and cannot expose the actual browser signal.
  await page.evaluate((endpoint) => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]) !== endpoint || JSON.parse(args[1].body).action !== "quote")
        return fetch(...args);
      window.fetch = fetch;
      window.priceSignal = args[1].signal;
      return new Promise((_, reject) =>
        window.priceSignal.addEventListener("abort", () => reject(Error("cancelled")), {
          once: true,
        }),
      );
    };
  }, endpoint);
  await price.click();
  await page.waitForFunction(() => !!window.priceSignal);
  const template = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const before = await template.inputValue();
  await template.fill(changed);
  await page.getByText("יש שינויי תכנון שלא נשמרו.").waitFor();
  assert.ok(
    await page.evaluate(() => window.priceSignal.aborted),
    "Editing must interrupt pricing without waiting for the deadline",
  );
  await template.fill(before);
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  await price.waitFor({ timeout: 3000 });
  assert.ok(await price.isEnabled());
  assert.equal(await confirm.count(), 0);
  fixture.verifyQueue(false);
  console.log("PASS editing interrupts obsolete pricing and restores the price button");
  if (mobile) fixture.interruptQuote();
  else fixture.delay("quote");
  await price.click();
  await expectText(region, /לא התקבלה הצעת מחיר תקפה/);
  assert.equal(await confirm.count(), 0);
  fixture.verifyQueue(false);
  await price.click();
  await region.getByRole("checkbox", { name: /בדקתי את הנמענים/ }).check();
  if (mobile) fixture.delay("confirm");
  await confirm.click();
  if (mobile) {
    await expectText(region, /עדיין לא ניתן לאמת/);
    assert.equal(await confirm.count(), 0);
    assert.equal(await price.count(), 0);
    fixture.verifyQueue(true);
    await lookup.click();
  }
  await expectText(region, /הקמפיין מתוזמן/);
  if (mobile) {
    fixture.delay("status");
    await lookup.click();
    await expectText(region, /לא ניתן לרענן את מצב ההודעות/);
    assert.equal(await region.getByText(/הקמפיין מתוזמן/).count(), 0);
    await fixture.changePhone();
  } else await fixture.editDraft();
  const reason = mobile ? /פרטי נמען, קישור או תשובה להזמנה השתנו/ : /הטיוטה השתנתה. התזמון הקודם/;
  await lookup.click();
  await expectText(region, reason);
  assert.equal(await region.getByText(/הקמפיין מתוזמן/).count(), 0);
  assert.equal(await confirm.count(), 0);
  fixture.verifyQueue(true);

  await page.reload();
  if (!mobile) fixture.delay("history");
  await button(page, "מעקב קמפיינים").click();
  if (!mobile) {
    await expectText(history, /לא הצלחנו לטעון את הקמפיינים/);
    await refresh.click();
  }
  await expectText(history, reason);
  if (mobile) {
    fixture.delay("deliveryDetails");
    await button(history, "פירוט לפי קבוצה").click();
    await expectText(history, /לא הצלחנו לטעון את הפירוט/);
    await refresh.click();
    await button(history, "פירוט לפי קבוצה").click();
    await expectText(history, /נדרשת בדיקה/);
  }
  await button(history, "ביטול תזמון").click();
  fixture.delay("cancel");
  await button(history, "אישור ביטול").click();
  await expectText(history, /לא ניתן לאמת את הביטול/);
  assert.equal(await button(history, "ביטול תזמון").count(), 0);
  await refresh.click();
  await history.getByText("בוטל", { exact: true }).waitFor();
  assert.deepEqual(
    fixture.calls.filter((a) => a === "confirm" || a === "cancel"),
    ["confirm", "cancel"],
  );
  fixture.verifyQueue(true);
  console.log(
    "PASS scheduled approval, blocked reason and read-only recovery",
    mobile ? "mobile" : "desktop",
  );
}

async function exercise(page, credentials, mobile, fixture, timingSeed, recovery) {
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
  const openDraft = button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד");
  await openDraft.waitFor();
  if (withoutProvider) assert.equal(await button(page, "מעקב קמפיינים").count(), 0);
  await openDraft.click();
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  const region = page.getByRole("region", { name: "עלות ואישור הקמפיין" });
  if (recovery) return checkRecovery(page, region, fixture, mobile);
  const price = button(region, "בדיקת עלות לכל הנמענים");
  const confirm = button(region, "אישור הקמפיין");
  const checkbox = region.getByRole("checkbox", { name: /בדקתי את הנמענים/ });
  if (withoutProvider) {
    await region.getByText("הצעת מחיר עדיין אינה זמינה").waitFor();
    assert.equal(await price.count(), 0);
    assert.equal(await checkbox.count(), 0);
    assert.equal(await confirm.count(), 0);
    assert.ok(await region.evaluate((el) => el.clientWidth >= el.scrollWidth));
    await page.getByRole("combobox", { name: "בחרו נמענים" }).selectOption("not_sent");
    await region.getByText("2", { exact: true }).waitFor();
    fixture.verifyQueue(false);
    assert.deepEqual(fixture.calls, []);
    return;
  }
  if (!mobile && !fixture.scheduled) {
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
  if (timingSeed) {
    const { owner, eventId, draft, version } = timingSeed;
    const timing = page.locator('input[type="datetime-local"]');
    const save = button(page, "שמור טיוטה");
    const saved = page.getByText("כל שינויי התכנון נשמרו.", { exact: true });
    const reload = button(page, "טען גרסה שמורה");
    const clear = button(page, "ניקוי מועד השליחה");
    const stored = async () => {
      const [row] = checked(
        await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }),
        "verify unchanged schedule",
      );
      assert.equal(row.version, version);
      assert.equal(row.draft.plannedSendLocal, draft.plannedSendLocal);
    };
    const partial = async () => {
      await timing.focus();
      if (fixture.scheduled) await timing.press("End");
      await timing.press(fixture.scheduled ? "Backspace" : "1");
      assert.ok(
        await timing.evaluate((el) => el.validity.badInput || (el.value && el.value.length < 16)),
        "Expected an incomplete native timestamp",
      );
    };
    await checkbox.check();
    assert.ok(await confirm.isEnabled());
    await partial();
    const state = {
      saved: await saved.isVisible(),
      saveEnabled: await save.isEnabled(),
      approved: (await confirm.isVisible()) && (await confirm.isEnabled()),
    };
    console.log(fixture.scheduled ? "Partial scheduled time" : "Partial new time", state);
    assert.deepEqual(state, { saved: false, saveEnabled: false, approved: false });
    assert.equal(await timing.getAttribute("aria-invalid"), "true");
    await region.getByText("מועד לא תקין", { exact: true }).waitFor();
    assert.ok(await price.isDisabled());
    await stored();
    let guarded = false;
    page.once("dialog", async (d) => {
      guarded = d.type() === "confirm";
      await d.dismiss();
    });
    await reload.click();
    assert.ok(guarded, "Reload must not silently clear the incomplete edit");
    await clear.click();
    assert.equal(await timing.inputValue(), "");
    assert.equal(await timing.evaluate((el) => el.validity.badInput), false);
    assert.equal(await timing.getAttribute("aria-invalid"), "false");
    assert.equal(await save.isEnabled(), fixture.scheduled);
    assert.equal(await price.isDisabled(), fixture.scheduled);
    // A complete but nonexistent minute is also different from no schedule.
    await timing.fill("2027-03-26T02:15");
    await region.getByText("מועד לא תקין", { exact: true }).waitFor();
    assert.ok((await save.isDisabled()) && (await price.isDisabled()));
    page.once("dialog", (d) => d.accept());
    await reload.click();
    await saved.waitFor();
    assert.equal(await timing.inputValue(), draft.plannedSendLocal);
    assert.equal(await timing.getAttribute("aria-invalid"), "false");
    if (!fixture.scheduled) {
      const date = page.getByLabel("תאריך החתונה", { exact: true });
      await date.press("1");
      await date.blur();
      assert.equal(await date.getAttribute("aria-invalid"), "true");
      assert.ok(
        !(await saved.isVisible()) && (await price.isDisabled()) && (await save.isDisabled()),
      );
      await button(page, "ניקוי תאריך החתונה").click();
      await saved.waitFor();
    }
    await quote();
    await checkbox.check();
    await fixture.changePhone();
    await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    await confirm.waitFor({ state: "hidden" });
    assert.ok(await price.isDisabled(), "No price until the new destination has a greeting");
    assert.deepEqual(fixture.calls, ["quote", "quote"]);
    await stored();
    if (fixture.scheduled) {
      await partial();
      await clear.click();
      await save.click();
      await saved.waitFor();
      const [cleared] = checked(
        await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }),
        "read explicitly cleared schedule",
      );
      assert.equal(cleared.version, version + 1);
      assert.equal(cleared.draft.plannedSendLocal, "");
      assert.equal(cleared.draft.template, draft.template);
    }
    fixture.verifyQueue(false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log(
      "PASS incomplete time, explicit clear, DST, restore, changed destination, no dispatch",
    );
    return;
  }
  const expected = mobile || fixture.scheduled ? ["quote"] : ["quote", "quote"];
  if (mobile && !fixture.scheduled) {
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
    // The editor accepts spaces, while the stored template and offer must use the canonical token.
    await page
      .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
      .fill(changed.replace("$שם_פרטי", "$שם פרטי"));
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
  const draft = region.locator('dl[aria-label="הטיוטה הנוכחית"]');
  const submitted = region.getByRole("group", { name: "פרטי הבקשה לאישור" });
  const timing = page.locator('input[type="datetime-local"]');
  const scheduledValue = await timing.inputValue();
  const scheduledTime = fixture.scheduled ? await draft.locator("bdi").innerText() : null;
  const lookup = button(region, "בדיקת מצב האישור");
  const checkSubmitted = async () => {
    const summary = await submitted.innerText();
    assert.ok(
      summary.includes("המספר העסקי של הזוג") && !summary.includes("המספר העסקי של המערכת"),
    );
    assert.match(summary, /2 קבוצות/);
    assert.match(summary, /1\.23/);
    assert.ok(summary.includes(scheduledTime ?? "הכנה מיד עם האישור"));
    assert.equal(await confirm.count(), 0);
    assert.equal(await price.count(), 0);
  };
  const audience = page.getByRole("combobox", { name: "בחרו נמענים" });
  const oneGroup = page
    .getByRole("group", { name: /קבוצות הזמנה שנבחרו/ })
    .getByRole("checkbox", { name: /משפחת שקד/ });
  const editAfterSubmit = async () => {
    await page.getByRole("radio", { name: /מרכזי/ }).check();
    await timing.fill(fixture.scheduled ? "" : "2099-11-10T11:33");
    await audience.selectOption("manual");
    await oneGroup.check();
    await draft.getByText("1", { exact: true }).waitFor();
    await draft.getByText("המספר העסקי של המערכת").waitFor();
    assert.equal(await draft.locator("bdi").count(), fixture.scheduled ? 0 : 1);
    await checkSubmitted();
  };
  await checkbox.check();
  if (fixture.scheduled) {
    await confirm.click();
    expected.push("confirm");
  } else if (mobile) {
    await confirm.click();
    await lookup.waitFor();
    assert.equal(fixture.calls.filter((action) => action === "confirm").length, 1);
    fixture.verifyQueue(true);
    await editAfterSubmit();
    await region
      .getByRole("alert")
      .filter({ hasText: /עדיין לא ניתן לאמת/ })
      .waitFor();
    await lookup.click();
    expected.push("confirm", "status");
  } else {
    await confirm.dblclick();
    expected.push("confirm");
  }
  const result = region.getByRole("status");
  await result.getByText(/^האישור נקלט/).waitFor();
  if (fixture.scheduled) await result.getByText(/הקמפיין מתוזמן/).waitFor();
  await result.getByText(/קבוצות שאושרו 2/).waitFor();
  if (!fixture.scheduled && mobile) {
    await button(page, "קישור").first().click();
    await page
      .getByRole("dialog")
      .getByText(/^הקישור פעיל עד/)
      .waitFor({ timeout: 4000 });
    await page.keyboard.press("Escape");
  } else if (!fixture.scheduled) {
    for (const name of ["משפחת שקד", "משפחת גפן"]) {
      await page
        .getByRole("row")
        .filter({ hasText: name })
        .getByText("פעיל", { exact: true })
        .waitFor({ timeout: 4000 });
    }
  }
  await checkDelivery(
    result,
    0,
    fixture.scheduled
      ? { "ממתינות לביצוע": 2 }
      : fixture.missingAck
        ? { "התקבלו אצל הספק": 1, "ללא אישור מהספק": 1 }
        : { "התקבלו אצל הספק": 2 },
  );
  if (fixture.missingAck) {
    await result.getByText(/כדי למנוע כפילות/).waitFor();
    const failStatus = (route) =>
      route.request().method() === "POST" ? route.abort("failed") : route.fallback();
    await page.route(endpoint, failStatus);
    await lookup.click();
    await region.getByText(/לא ניתן לרענן את מצב ההודעות/).waitFor();
    // The edited draft still has its own status message. Hide only the obsolete delivery data.
    assert.equal(await region.getByRole("progressbar").count(), 0);
    assert.equal(await region.getByText(/קבוצות שאושרו/).count(), 0);
    assert.equal(await region.getByText(/כדי למנוע כפילות/).count(), 0);
    assert.equal(await confirm.count(), 0);
    await page.unroute(endpoint, failStatus);
    await lookup.click();
    expected.push("status");
    await result.getByText(/כדי למנוע כפילות/).waitFor();
  }
  if (!mobile || fixture.scheduled) await editAfterSubmit();
  await checkSubmitted();
  await result.getByText(/קבוצות שאושרו 2/).waitFor();
  assert.deepEqual(fixture.calls, expected);
  fixture.verifyQueue(true);
  assert.ok(
    await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Horizontal overflow",
  );
  // Restore the unmodified draft before navigating to campaign history.
  await oneGroup.uncheck();
  await audience.selectOption("all");
  await timing.fill(scheduledValue);
  await page.getByRole("radio", { name: /של הזוג/ }).check();
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  await checkSubmitted();
  await checkHistory(page, fixture, mobile);
  await openDraft.click();
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  const filter = page.getByRole("combobox", { name: "בחרו נמענים" });
  const countIs = (n) => region.getByText(String(n), { exact: true }).waitFor();
  await filter.selectOption("not_sent");
  if (mobile) {
    const retry = button(page, "בדקו שוב הזמנות קודמות");
    await retry.waitFor();
    await countIs("טרם אומת");
    assert.equal(await button(page, "שמור טיוטה").isDisabled(), true);
    assert.equal(
      await page.getByRole("combobox", { name: /תצוגה מקדימה לפי קבוצת הזמנה/ }).count(),
      0,
    );
    await retry.click();
  }
  const eligible = fixture.scheduled ? 2 : mobile ? 0 : 1;
  await countIs(eligible);
  await page.getByText(new RegExp("קבוצות שהוצאו מהבחירה · " + (2 - eligible))).waitFor();
  if (!eligible) await page.getByText("אין קבוצות נוספות להזמנה ראשונה.").waitFor();
  if (eligible === 1) {
    const example = page.getByRole("combobox", { name: /תצוגה מקדימה לפי קבוצת הזמנה/ });
    assert.equal(await example.locator("option").count(), 1);
    assert.match(await example.locator("option").innerText(), /משפחת שקד/);
  }
  assert.ok(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth));
  // A handoff for a selected group still counts even if a different group
  // outside the manual audience is eligible for a first invitation.
  await filter.selectOption("manual");
  const selected = page.getByRole("group", { name: /קבוצות הזמנה שנבחרו/ });
  const gefen = selected.getByRole("checkbox", { name: /משפחת גפן/ });
  await gefen.check();
  await countIs(1);
  const within = page.getByLabel("סינון בתוך הבחירה הידנית");
  await within.selectOption("not_sent");
  const eligibleWithin = fixture.scheduled ? 1 : 0;
  await page.getByText(new RegExp("מתאימות כעת " + eligibleWithin + " מתוך 1")).waitFor();
  await countIs(eligibleWithin);
  await within.selectOption("all");
  await countIs(1);
  await gefen.uncheck();
  await filter.selectOption("all");
  await countIs(2);
  if (!fixture.scheduled && !fixture.missingAck) {
    const stats = page.getByRole("region", { name: "סיכום אישורי הגעה" });
    await stats.getByText("0/2 קבוצות", { exact: true }).waitFor();
    await fixture.replyFromGuest(page.context().browser());
    await button(page.locator("main header"), "רענון").click();
    await stats.getByText("1/2 קבוצות", { exact: true }).waitFor();
    await stats.getByText("50%", { exact: true }).waitFor();
    await filter.selectOption("awaiting_only");
    await countIs(1);
    const preview = page.getByRole("combobox", { name: /תצוגה מקדימה לפי קבוצת הזמנה/ });
    const names = await preview.locator("option").allTextContents();
    assert.ok(
      names.length === 1 && names[0].includes("משפחת שקד"),
      "Exclude partial replies from nonrespondents",
    );
    await filter.selectOption("unanswered");
    await countIs(2);
    assert.equal(await preview.locator("option").count(), 2);
    await filter.selectOption("all");
    await button(page, "סגירת הטיוטה").click();
    await button(page, "מעקב קמפיינים").click();
    await button(page, "פירוט לפי קבוצה").click();
    const details = page.getByRole("region", { name: "מסירה לפי קבוצה", exact: true });
    const rate = details.getByText("השיבו 1 מתוך 2 קבוצות (50%)", { exact: true });
    await rate.waitFor();
    const replyFilter = details.getByLabel("סינון לפי מענה");
    const remind = button(details, "הכנת תזכורת (1)");
    await replyFilter.selectOption("awaiting");
    assert.equal(await details.locator("li").count(), 1);
    if (mobile) {
      // The reply arrives after the operator reviews the list, before draft hydration.
      const draftUrl = API_URL + "/rest/v1/rpc/get_workspace_rsvp_campaign_draft";
      const release = Promise.withResolvers();
      const pause = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await release.promise;
        await route.continue();
      };
      await page.route(draftUrl, pause);
      try {
        await Promise.all([
          page.waitForRequest((r) => r.url() === draftUrl && r.method() === "POST"),
          remind.click(),
        ]);
        await fixture.recordLateReply();
      } finally {
        release.resolve();
        await page.unroute(draftUrl, pause);
      }
      await page.getByText(/מתאימות כעת 0 מתוך 1 קבוצות שבחרתם/).waitFor();
      assert.equal(await preview.count(), 0);
      await stats.getByText("2/2 קבוצות", { exact: true }).waitFor();
    } else {
      assert.equal(await remind.count(), 0, "A failed delivery is not a reminder");
      const listUrl = API_URL + "/rest/v1/rpc/list_workspace_rsvps_with_link_id**";
      const offline = (route) => route.abort("failed");
      await page.route(listUrl, offline);
      try {
        await button(page.locator("main header"), "רענון").click();
        await details.getByText(/לא ניתן לאמת את המענה/).waitFor({ timeout: 15000 });
        assert.equal(await rate.count(), 0);
        assert.equal(await details.locator("li").count(), 0);
        assert.equal(await replyFilter.isDisabled(), true);
      } finally {
        await page.unroute(listUrl, offline);
      }
      await button(details, "רענון תשובות").click();
      await rate.waitFor();
      assert.equal(await replyFilter.inputValue(), "awaiting");
      await details.locator("li").getByText("משפחת שקד", { exact: true }).waitFor();
    }
    console.log(
      "PASS personal invitation, independent public reply, delivery state and reminder audience",
      mobile ? "mobile" : "desktop",
    );
  }
  assert.equal(fixture.calls.filter((action) => action === "confirm").length, 1);
  fixture.verifyQueue(true);
  console.log("PASS first invitations", mobile ? "mobile retry" : "desktop", eligible, "eligible");
}

async function reviewWeddingDate(page, credentials, seedData, fixture) {
  const { owner, eventId, draft, version } = seedData;
  const stored = { ...draft, template: "ניפגש ב־$תאריך_החתונה! $קישור", weddingDate: "2028-04-15" };
  const [older] = checked(
    await owner.rpc("save_workspace_rsvp_campaign_draft", {
      _event_id: eventId,
      _expected_version: version,
      _draft: stored,
    }),
    "dated draft",
  );
  checked(
    await owner
      .from("events")
      .update({ wedding_date: "2028-04-18" })
      .eq("id", eventId)
      .select("id")
      .single(),
    "event rescheduled",
  );
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(credentials.email);
  await page.locator('input[type="password"]').fill(credentials.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  const open = async () => {
    await page.goto(app + "/rsvp");
    await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
    await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  };
  await open();
  const date = page.getByLabel("תאריך החתונה", { exact: true });
  const price = button(page, "בדיקת עלות לכל הנמענים");
  const discrepancy = page.getByRole("alert").filter({ hasText: /התאריך בטיוטה/ });
  assert.match(await discrepancy.innerText(), /15\/04\/2028.*18\/04\/2028/s);
  assert.equal(await date.inputValue(), stored.weddingDate);
  assert.ok(await price.isDisabled());
  await button(page, "שימוש בתאריך שבטיוטה").click();
  await page
    .getByRole("status")
    .filter({ hasText: /בחרתם להשתמש בתאריך שבטיוטה/ })
    .waitFor();
  assert.ok(await price.isEnabled());
  // Only the workspace date changes. The custom greeting, draft version and
  // recipients stay identical. The server must detect a stale review before pricing.
  const move = async (day) =>
    checked(
      await owner
        .from("events")
        .update({ wedding_date: "2028-04-" + day })
        .eq("id", eventId)
        .select("id")
        .single(),
      "concurrent change to the date",
    );
  await move(19);
  await price.click();
  await discrepancy.filter({ hasText: "19/04/2028" }).waitFor();
  assert.equal(fixture.priceRequests, 0);
  assert.ok(await price.isDisabled());
  await button(page, "שימוש בתאריך שבטיוטה").click();
  await price.click();
  await page.getByText("עלות כוללת ל־2 קבוצות", { exact: true }).waitFor();
  assert.equal(fixture.priceRequests, 1);
  const choices = page.locator("details").filter({ hasText: "בדיקת קישור אמיתי לקבוצה" });
  await choices.locator("summary").click();
  const issue = button(choices, "הפקת קישור אישי").first();
  await issue.click();
  const replace = button(choices, "הפקת קישור חדש");
  await replace.waitFor();
  const links = async () =>
    checked(
      await owner.rpc("list_workspace_rsvps_with_link_id", { _event_id: eventId }),
      "check live links",
    )
      .filter((row) => row.active_link_id)
      .map((row) => row.active_link_id);
  const before = await links();
  assert.equal(before.length, 1);
  await move(20);
  page.once("dialog", (dialog) => dialog.accept());
  await replace.click();
  await discrepancy.filter({ hasText: "20/04/2028" }).waitFor();
  assert.ok(await replace.isDisabled());
  assert.deepEqual(await links(), before);
  await move(18);
  await page.getByRole("button", { name: /רענן נמענים .*לפני בדיקת הקמפיין/ }).click();
  await discrepancy.filter({ hasText: "18/04/2028" }).waitFor();
  await open();
  await discrepancy.waitFor();
  assert.ok(await price.isDisabled());
  await button(page, "עדכון לתאריך האירוע").click();
  assert.equal(await date.inputValue(), "2028-04-18");
  assert.ok(await price.isDisabled(), "date edits must be saved before a quote");
  await button(page, "שמור טיוטה").click();
  await page.getByText("כל שינויי התכנון נשמרו.").waitFor();
  const [saved] = checked(
    await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }),
    "verify updated date",
  );
  assert.ok(saved.version > older.version);
  assert.equal(saved.draft.weddingDate, "2028-04-18");
  assert.equal(saved.draft.template, stored.template);
  // Simulate a legacy row saved before the calendar check in the RPC.
  sql(
    `update public.rsvp_campaign_drafts set draft=jsonb_set(draft,'{weddingDate}','"2027-02-29"') where event_id='${eventId}'`,
  );
  await open();
  await page
    .getByRole("alert")
    .filter({ hasText: /תאריך החתונה אינו תקין/ })
    .first()
    .waitFor();
  assert.equal(await date.getAttribute("aria-invalid"), "true");
  assert.ok(await price.isDisabled());
  assert.ok(await button(page, "שמור טיוטה").isDisabled());
  await button(page, "ניקוי תאריך החתונה").click();
  assert.equal(await date.inputValue(), "");
  assert.ok(await price.isDisabled());
  await choices.locator("summary").click();
  await replace.waitFor();
  assert.ok((await replace.isDisabled()) && (await issue.isDisabled()));
  assert.deepEqual(await links(), before);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(fixture.calls, ["quote", "quote"]);
  console.log(
    "PASS dated preview detects concurrent rescheduling before pricing or link replacement, one reviewed quote, missing date blocked",
  );
}
async function run(
  browser,
  mobile,
  {
    scheduled = false,
    missingAck = false,
    dateReview = false,
    timing = false,
    recovery = false,
  } = {},
) {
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
    const seedData = await seed(user.id, credentials, scheduled);
    const fixture = reviewFixture(seedData, mobile, missingAck, dateReview);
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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|46321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    if (recovery) await page.clock.install();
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
    const check = dateReview
      ? reviewWeddingDate(page, credentials, seedData, fixture)
      : exercise(page, credentials, mobile, fixture, timing ? seedData : null, recovery);
    await Promise.race([check, failedRoute.promise]);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "remove user");
    }
  }
}
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  if (!withoutProvider && !timingOnly) {
    await run(browser, true, { scheduled: true, recovery: true });
    await run(browser, false, { scheduled: true, recovery: true });
  }
  if (!withoutProvider && !recoveryOnly) {
    await run(browser, false, { scheduled: true, timing: true });
    await run(browser, true, { timing: true });
  }
  if (!timingOnly && !recoveryOnly) {
    if (!withoutProvider) await run(browser, true, { dateReview: true });
    await run(browser, true);
    await run(browser, false);
    if (!withoutProvider) {
      await run(browser, true, { scheduled: true });
      await run(browser, false, { scheduled: true });
      await run(browser, true, { missingAck: true });
    }
  }
} finally {
  await browser.close();
}
if (!timingOnly && !recoveryOnly)
  console.log(
    withoutProvider
      ? "PASS mobile and desktop unavailable pricing without review requests"
      : "PASS mobile and desktop saved campaign review, stale recipient, quote invalidation, explicit approval, dropped response, one claim, scheduled cancellation, receipt totals, per-group delivery, stale summary, missing provider ACK and lookup recovery",
  );
