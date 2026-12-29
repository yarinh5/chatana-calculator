// Start tests/local-browser-qa.mjs with --advisor-review on wedding-os-qa first.
// node --experimental-strip-types tests/local-advisor-review.mjs <qa-dir> <playwright-root>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ADVISOR_QUESTIONS, validateAdvisorRequest } from "../src/lib/ai-advisor.ts";
import { createAdvisorApprovals } from "../supabase/functions/_shared/advisor-approvals.ts";
import { createAdvisorHandler } from "../supabase/functions/_shared/advisor.ts";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, PUBLISHABLE_KEY, app, service, account, checked, cleanupAccounts, chromium } =
  localAuthFixture(false);
const endpoint = API_URL + "/functions/v1/advisor";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const answer = {
  version: 1,
  summary: "נותר מרווח בתקציב החתונה.",
  recommendations: [{ code: "REVIEW_BUDGET", reason: "כדאי לבדוק את סעיפי התקציב." }],
};

async function seed(owner) {
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  checked(
    await owner.client
      .from("guest_settings")
      .update({ total_invited: 80, attendance_rate: 80, reserve: 5, avg_envelope_price: 400 })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "guest settings",
  );
  checked(await owner.client.from("event_budget_plans").insert({ event_id, amount: 6500 }), "plan");
  checked(
    await owner.client.from("expenses").insert({
      event_id,
      name: "ספק לבדיקה פרטית",
      category: "photo",
      price: 5000,
      meal_price: null,
    }),
    "expense",
  );
  return event_id;
}

// Reject requests made without a click, including retries after a lost response.
function bridge(owner, eventId) {
  const question = { eventId, intent: { kind: "budget_review" }, basis: "manual" };
  const scope = { ...question, actorId: owner.id };
  const calls = [];
  const sent = [];
  let permit = null;
  let offerLifetime;
  let offer;
  const handler = createAdvisorHandler({
    allowedOrigin: app,
    projectUrl: API_URL,
    publishableKey: PUBLISHABLE_KEY,
    integration: createAdvisorApprovals(service, {
      async quote(verified) {
        assert.ok(isDeepStrictEqual(verified, scope));
        offer = {
          approvalId: randomUUID(),
          maxMinor: 7,
          currency: "ILS",
          expiresAtMs: Date.now() + offerLifetime,
        };
        return offer;
      },
      async bind(verified, approved) {
        assert.ok(isDeepStrictEqual(verified, scope) && isDeepStrictEqual(approved, offer));
        return async (facts) => {
          sent.push(facts);
          assert.ok(validateAdvisorRequest(facts));
          assert.ok(
            isDeepStrictEqual(facts.finance, { planned: 6500, committed: 5000, variance: 1500 }),
          );
          return answer;
        };
      },
    }),
  });
  async function routeAdvisor(route) {
    const req = route.request();
    const headers = await req.allHeaders();
    if (req.method() === "OPTIONS") {
      const preflight = await handler(
        new Request(endpoint, { method: "OPTIONS", headers: { origin: headers.origin } }),
      );
      return route.fulfill({
        status: preflight.status,
        headers: Object.fromEntries(preflight.headers),
      });
    }
    assert.ok(
      permit &&
        req.method() === "POST" &&
        headers.origin === app &&
        headers.authorization?.startsWith("Bearer "),
    );
    const { action, behavior } = permit;
    offerLifetime = behavior === "expire" ? 2000 : 60000;
    permit = null;
    const expected =
      action === "quote"
        ? { ...question, action }
        : { ...question, action, confirmed: true, offer };
    assert.ok(isDeepStrictEqual(req.postDataJSON(), expected));
    calls.push(action);
    const response = await handler(
      new Request(endpoint, {
        method: "POST",
        body: req.postData(),
        headers: {
          origin: headers.origin,
          authorization: headers.authorization,
          "content-type": headers["content-type"],
        },
      }),
    );
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.ok(isDeepStrictEqual(json, action === "quote" ? offer : answer));
    // The real local handler and database have finished before either failure is injected.
    if (behavior === "lose") return route.abort("failed");
    if (behavior === "hold") {
      held.resolve();
      await release.promise;
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      json,
    });
    if (behavior === "hold") delivered.resolve();
  }
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  return {
    routeAdvisor,
    calls,
    sent,
    held,
    release,
    delivered,
    expect(action, behavior) {
      assert.equal(permit, null);
      permit = { action, behavior };
    },
  };
}

async function exercise(page, owner, qa) {
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local advisor QA login failed");
  }
  await page.goto(app + "/dashboard", { waitUntil: "networkidle" });
  const region = page.getByRole("region", { name: "יועץ AI", exact: true });
  const result = region.getByRole("region", { name: "תוצאות החישוב" });
  const review = region.getByRole("region", { name: "הסבר לתוצאות" });
  const checkCost = button(review, "בדיקת עלות להסבר");
  const confirm = button(review, "אישור וקבלת הסבר");
  const calculate = button(region, "הצגת חישוב");
  const changeQuestion = button(region, ADVISOR_QUESTIONS.break_even_gift);
  const explanation = region.getByText(answer.summary, { exact: true });
  const checkLayout = async () => {
    assert.ok(
      await review.evaluate(
        (el) =>
          getComputedStyle(el).direction === "rtl" &&
          el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
      "RTL or horizontal overflow",
    );
  };
  const compute = async () => {
    await button(region, ADVISOR_QUESTIONS.budget_review).click();
    await calculate.click();
    await result.waitFor();
    const text = (await result.innerText()).replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ");
    for (const amount of ["5,000 ₪", "6,500 ₪", "1,500 ₪"])
      assert.ok(text.includes(amount), "Local calculation missing");
    await checkCost.waitFor();
    assert.equal(await confirm.count(), 0);
    assert.equal(await explanation.count(), 0);
  };
  const price = async (behavior) => {
    const sent = qa.sent.length;
    qa.expect("quote", behavior);
    await checkCost.click();
    await confirm.waitFor();
    const terms = await review.innerText();
    assert.ok(/\b0\.07\b/.test(terms) && terms.includes("ILS") && terms.includes("בתוקף עד"));
    assert.equal(qa.sent.length, sent);
    await checkLayout();
  };
  await compute();
  assert.equal(qa.calls.length, 0);
  await price();
  await button(review, "ביטול").click();
  await checkCost.waitFor();
  assert.equal(await confirm.count(), 0);
  assert.equal(qa.sent.length, 0);

  await price("expire");
  await review.getByText(/הצעת המחיר פגה/).waitFor();
  assert.equal(await confirm.count(), 0);
  assert.equal(qa.sent.length, 0);

  await price();
  qa.expect("confirm");
  await confirm.dblclick();
  await explanation.waitFor();
  await review.getByText(answer.recommendations[0].reason, { exact: true }).waitFor();
  assert.equal(qa.sent.length, 1);
  await checkLayout();
  await changeQuestion.click();
  await compute();
  await price();
  qa.expect("confirm", "lose");
  await confirm.click();
  await review.getByText(/לא התקבלה תשובה מאומתת/).waitFor();
  await checkCost.waitFor();
  assert.equal(qa.sent.length, 2);
  assert.equal(await confirm.count(), 0);
  assert.equal(await explanation.count(), 0);

  await price();
  qa.expect("confirm", "hold");
  await confirm.click();
  await qa.held.promise;
  await changeQuestion.click();
  await calculate.click();
  await result.getByText("מעטפה ממוצעת לאיזון לכל אורח שמגיע").waitFor();
  const finished = page.waitForEvent("requestfinished", (request) => request.url() === endpoint);
  qa.release.resolve();
  await Promise.all([qa.delivered.promise, finished]);
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  assert.equal(await explanation.count(), 0);
  assert.equal(await confirm.count(), 0);
  assert.equal(qa.sent.length, 3);
  assert.deepEqual(qa.calls, [
    "quote",
    "quote",
    "quote",
    "confirm",
    "quote",
    "confirm",
    "quote",
    "confirm",
  ]);
}

async function checkExpired(page, eventId) {
  checked(
    await service
      .from("subscriptions")
      .update({ trial_expires_at: new Date(Date.now() - 86400000).toISOString() })
      .eq("event_id", eventId)
      .select("event_id")
      .single(),
    "expire trial",
  );
  await page.reload({ waitUntil: "networkidle" });
  const region = page.getByRole("region", { name: "יועץ AI", exact: true });
  await button(region, ADVISOR_QUESTIONS.budget_review).click();
  await button(region, "הצגת חישוב").click();
  await region.getByRole("region", { name: "תוצאות החישוב" }).waitFor();
  assert.equal(await region.getByRole("region", { name: "הסבר לתוצאות" }).count(), 0);
}

async function run(browser, owner, eventId, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const qa = bridge(owner, eventId);
  const failure = Promise.withResolvers();
  const timeout = setTimeout(() => failure.reject(Error("Local advisor browser timeout")), 45000);
  try {
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === app || (url.origin === API_URL && !url.pathname.startsWith("/functions/")))
        return route.continue();
      return route.abort();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (socket) =>
      socket.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.route(endpoint, async (route) => {
      try {
        await qa.routeAdvisor(route);
      } catch (error) {
        const status =
          error?.code === "ERR_ASSERTION" && typeof error.actual === "number" ? error.actual : null;
        failure.reject(
          Error("Advisor request boundary check failed" + (status ? " (HTTP " + status + ")" : "")),
        );
        await route.abort("failed").catch(() => {});
      }
    });
    await Promise.race([exercise(page, owner, qa), failure.promise]);
    if (!mobile) {
      await Promise.race([checkExpired(page, eventId), failure.promise]);
      console.log("PASS expired Trial retains calculator without pricing or confirmation");
    }
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "RTL budget, opt-in, cancellation, offer expiry, one provider call per approval, lost and late replies",
    );
  } finally {
    clearTimeout(timeout);
    qa.release.resolve();
    await context.close();
  }
}

const browser = await chromium.launch();
try {
  const owner = await account();
  const eventId = await seed(owner);
  for (const mobile of [true, false]) await run(browser, owner, eventId, mobile);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
