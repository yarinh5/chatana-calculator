// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-advisor.mjs <wedding-os-qa directory> [Playwright package root]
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
const privateMarker = "qa-advisor-" + randomUUID();
const questions = {
  budget: "איך כדאי לבחון את התקציב?",
  payments: "על מה כדאי לשים לב לפני סגירת תשלומים?",
  gaps: "אילו פערים בתכנון כדאי לבדוק?",
  guests: "האם כדאי להקטין את רשימת המוזמנים?",
  envelope: "כמה צריכה להיות המעטפה הממוצעת כדי שלא נפסיד?",
  savings: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
  vendors: "מה מצב ההוצאות לספקים?",
};

function checked({ error, data }, action) {
  if (error)
    throw Error(
      "Local advisor fixture failed at " + action + " (" + (error.code ?? "unknown") + ")",
    );
  return data;
}

async function seed(userId, credentials, premium) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  const { id: eventId } = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "owner event",
  );
  if (premium) {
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
      "Premium fixture",
    );
  }
  checked(
    await owner
      .from("guest_settings")
      .update({
        total_invited: 100,
        attendance_rate: 80,
        reserve: 5,
        avg_envelope_price: 400,
      })
      .eq("event_id", eventId)
      .select("event_id")
      .single(),
    "guest settings",
  );
  checked(
    await owner.from("event_budget_plans").insert({ event_id: eventId, amount: 35000 }),
    "budget",
  );
  const { id: vendorId } = checked(
    await owner
      .from("vendors")
      .insert({ event_id: eventId, business_name: "צילום לבדיקות", category: "photo" })
      .select("id")
      .single(),
    "vendor",
  );
  const expenses = checked(
    await owner
      .from("expenses")
      .insert([
        {
          event_id: eventId,
          name: "מנות בדיקה",
          category: "venue",
          price: 0,
          meal_price: 250,
          vendor_id: null,
        },
        {
          event_id: eventId,
          name: "צילום בדיקה",
          category: "photo",
          price: 9007,
          meal_price: null,
          vendor_id: vendorId,
        },
      ])
      .select("id,vendor_id"),
    "expenses",
  );
  const fixed = expenses.find((row) => row.vendor_id === vendorId);
  assert.ok(expenses.length === 2 && fixed);
  if (premium) {
    checked(
      await owner.from("expense_payments").insert({ expense_id: fixed.id, amount: 1007 }),
      "payment",
    );
  }
  return { owner, eventId };
}

const button = (root, name) => root.getByRole("button", { name, exact: true });
async function checkAdvisor(region, premium) {
  const question = region.getByRole("textbox", { name: "השאלה שלי", exact: true });
  const calculate = button(region, "הצגת חישוב");
  const result = region.getByRole("region", { name: "תוצאות החישוב" });
  const choose = async (name) => {
    await button(region, name).click();
    assert.ok((await question.inputValue()) === name, "Suggestion must populate the question");
    assert.ok(!(await result.isVisible()), "New question retained old answer");
  };
  const show = async (...amounts) => {
    await calculate.click();
    await result.waitFor();
    assert.equal(
      await region.getByRole("region", { name: "הסבר לתוצאות" }).count(),
      0,
      "Price review must stay disabled without the local QA flag",
    );
    const text = (await result.innerText()).replace(/[\u200e\u200f]/g, "").replace(/\s+/g, " ");
    assert.ok(text.length > 0 && !text.includes(privateMarker));
    for (const amount of amounts) {
      const expected = amount.toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
      assert.ok(text.includes(expected), "Missing result amount " + expected);
    }
    assert.ok(
      await region.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
      "Horizontal overflow in advisor",
    );
    return text;
  };

  await region
    .getByText(/חישוב מקומי/)
    .first()
    .waitFor();
  assert.equal(await region.evaluate((el) => getComputedStyle(el).direction), "rtl");
  await choose(questions.budget);
  await show(30257, 35000, 4743);
  await choose(questions.envelope);
  // Costs include 85 meals, but only 80 attendees contribute. 30,257 / 80
  // requires rounding 378.2125 up to the next agora to cover all expenses.
  assert.ok(/\b80\b/.test(await show(30257, 378.22)), "Incorrect number of contributors");
  await choose(questions.guests);
  await region.getByRole("spinbutton", { name: "בכמה מוזמנים לצמצם?" }).fill("10");
  // Eight fewer meals save 2,000 but reduce income by 3,200.
  assert.ok(/\b72\b/.test(await show(28257, 28800, 1200)), "Incorrect reduced attendance");
  await choose(questions.savings);
  await show(16743);
  await question.fill("איך אפשר להוריד את עלות החתונה ב־5,000 ₪?");
  assert.ok(!(await result.isVisible()));
  await show(6743);
  await choose(questions.vendors);
  await show(9007);
  if (premium) {
    await choose(questions.payments);
    await show(29250);
  } else {
    assert.equal(await button(region, questions.payments).count(), 0);
    await question.fill(questions.payments);
    assert.ok(
      (await calculate.isDisabled()) && !(await result.isVisible()),
      "Trial payment answer exposed",
    );
  }
  await choose(questions.gaps);
  await show();
  await question.fill("שאלה לא נתמכת " + privateMarker + "@example.test");
  await question.blur();
  assert.ok(
    (await calculate.isDisabled()) && !(await result.isVisible()),
    "Unsupported question retained old answer",
  );
}

async function checkForecast(page, income, net, planned, committed) {
  const summary = page.getByRole("region", { name: "תחזית כספית", exact: true });
  const money = (value) => value.toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
  const amount = async (label, value) => {
    const card = summary.getByText(label, { exact: true }).locator("../..");
    await card.getByText(money(value), { exact: true }).waitFor();
  };
  await amount("הכנסות צפויות ממעטפות", income);
  await amount(net < 0 ? "הפסד צפוי" : net === 0 ? "איזון צפוי" : "רווח צפוי", Math.abs(net));
  const chart = page.getByRole("figure", { name: "תכנון מול התחייבויות", exact: true });
  if (planned === null) {
    await page.getByText(/להשוואה חזותית נדרש יעד/).waitFor();
    assert.equal(await chart.count(), 0);
    return;
  }
  const scale = Math.max(planned, committed);
  for (const [name, value] of [
    ["תקציב מתוכנן", planned],
    ["עלות ההתחייבויות", committed],
  ]) {
    const bar = chart.getByRole("meter", { name, exact: true });
    await bar.waitFor();
    assert.equal(Number(await bar.getAttribute("aria-valuenow")), value);
    assert.equal(Number(await bar.getAttribute("aria-valuemax")), scale);
    assert.equal(await bar.getAttribute("aria-valuetext"), money(value));
    const ratio = await bar.evaluate(
      (el) => el.firstElementChild.getBoundingClientRect().width / el.getBoundingClientRect().width,
    );
    assert.ok(Math.abs(ratio - value / scale) < 0.002, "Invalid bar width for " + name);
  }
  for (const region of [chart, summary]) {
    assert.ok(
      await region.evaluate(
        (el) =>
          getComputedStyle(el).direction === "rtl" &&
          el.clientWidth >= el.scrollWidth &&
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    );
  }
}

async function checkAttendanceRounding(page, region, fixture) {
  const change = async (total_invited, attendance_rate) =>
    checked(
      await fixture.owner
        .from("guest_settings")
        .update({ total_invited, attendance_rate })
        .eq("event_id", fixture.eventId)
        .select("event_id")
        .single(),
      "rounding fixture",
    );
  await change(150, 57);
  try {
    await page.reload({ waitUntil: "networkidle" });
    await region.scrollIntoViewIfNeeded();
    // 85.5 rounds to 86. Only expenses include the five reserve seats.
    const hint = await page.getByText(/~\d+ אורחים צפויים/).innerText();
    assert.match(hint, /~86 אורחים צפויים/);
    await checkForecast(page, 34400, 2643, 35000, 31757);
    await button(region, questions.envelope).click();
    await button(region, "הצגת חישוב").click();
    const advice = region.getByRole("region", { name: "תוצאות החישוב" });
    await advice.getByText("86", { exact: true }).waitFor();
    await advice.getByText(/369\.27/).waitFor();

    await page.goto(app + "/scenarios", { waitUntil: "networkidle" });
    const form = page.getByRole("group", { name: "תרחיש בסיס · נתוני האירוע" });
    const result = page.getByRole("heading", { name: "תוצאת התרחיש הקיים" }).locator("..");
    const checkValue = async (label, expected) => {
      const dd = result.getByText(label, { exact: true }).locator("../dd");
      await dd.waitFor();
      const raw = await dd.innerText();
      assert.equal(Number(raw.replace(/[,\s₪\u200e\u200f]/g, "")), expected, label);
    };
    await checkValue("מגיעים לפי שיעור ההגעה", 86);
    await checkValue("הוצאות צפויות", 31757);
    await checkValue("הכנסות ממתנות", 34400);
    await checkValue("פער מול המסגרת", 3243);
    const invitees = form.getByRole("spinbutton", { name: /מספר מוזמנים/ });
    const rate = form.getByRole("spinbutton", { name: /שיעור הגעה צפוי/ });
    await invitees.fill("500");
    await invitees.press("Tab");
    assert.ok(
      await rate.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          el === document.activeElement &&
          el.matches(":focus-visible") &&
          style.outlineStyle !== "none" &&
          Number.parseFloat(style.outlineWidth) >= 2
        );
      }),
      "No visible keyboard focus on attendance rate",
    );
    await rate.fill("53.3");
    await checkValue("מגיעים לפי שיעור ההגעה", 267);
    await checkValue("הוצאות צפויות", 77007);
    await checkValue("הכנסות ממתנות", 106800);
    const actual = form.getByRole("spinbutton", { name: /אורחים בפועל/ });
    await actual.fill("0");
    await checkValue("אורחים בפועל", 0);
    await checkValue("הוצאות צפויות", 10257);
    await checkValue("הכנסות ממתנות", 0);
    await actual.fill("");
    await checkValue("מגיעים לפי שיעור ההגעה", 267);
    assert.ok(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth));
    const saved = checked(
      await fixture.owner
        .from("guest_settings")
        .select("total_invited,attendance_rate,reserve")
        .eq("event_id", fixture.eventId)
        .single(),
      "scenario isolation",
    );
    assert.deepEqual(saved, { total_invited: 150, attendance_rate: 57, reserve: 5 });
  } finally {
    await change(100, 80);
  }
}

async function exercise(browser, credentials, mobile, premium, fixture) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    let watching = false;
    let outbound = 0;
    await context.route("**/*", (route) => {
      const request = route.request();
      const origin = new URL(request.url()).origin;
      const local = origin === app || origin === API_URL;
      // Only observe the calculation window, after normal dashboard reads settle.
      // Never allow an attempted write, external request or question to reach a server.
      if (
        watching &&
        (!local ||
          origin === API_URL ||
          request.method() !== "GET" ||
          ["fetch", "xhr", "document", "ping", "eventsource"].includes(request.resourceType()) ||
          request.url().includes(privateMarker))
      ) {
        outbound++;
        return route.abort();
      }
      return local ? route.continue() : route.abort();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => {
      if (watching) outbound++;
      ws.close();
    });
    const page = await context.newPage();
    page.on("websocket", (socket) =>
      socket.on("framesent", ({ payload }) => {
        if (watching && payload.toString().includes(privateMarker)) outbound++;
      }),
    );
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    // Start a fresh document so network idle refers to this Dashboard, not the login page.
    await page.goto(app + "/dashboard", { waitUntil: "networkidle" });
    const region = page.getByRole("region", { name: "יועץ AI", exact: true });
    await region.scrollIntoViewIfNeeded();
    await button(region, questions.budget).waitFor();
    const summaryText = (label) =>
      page.getByText(label, { exact: true }).locator("../..").innerText();
    // 80 guests pay, 85 meals including reserves are charged. Payments never change the forecast.
    await checkForecast(page, 32000, 1743, 35000, 30257);
    assert.match(await summaryText("עלות ממוצעת לאורח"), /378\.21 ₪/);
    assert.match(await summaryText("עלות למעטפה (כיסוי)"), /378\.22 ₪/);
    watching = true;
    await checkAdvisor(region, premium);
    assert.equal(outbound, 0, "Unexpected network activity while calculating");
    assert.equal(context.pages().length, 1);
    assert.ok(page.url() === app + "/dashboard");
    watching = false;
    await checkAttendanceRounding(page, region, fixture);
    if (!mobile && !premium) {
      await page.goto(app + "/dashboard", { waitUntil: "networkidle" });
      checked(
        await fixture.owner
          .from("guest_settings")
          .update({ attendance_rate: 0 })
          .eq("event_id", fixture.eventId)
          .select("event_id")
          .single(),
        "zero attendees",
      );
      await page.reload({ waitUntil: "networkidle" });
      await region.scrollIntoViewIfNeeded();
      await checkForecast(page, 0, -10257, 35000, 10257);
      assert.match(await summaryText("עלות למעטפה (כיסוי)"), /לא ניתן לחשב/);
      watching = true;
      await button(region, questions.envelope).click();
      await button(region, "הצגת חישוב").click();
      await region.getByText(/אין כרגע מגיעים צפויים/).waitFor();
      assert.equal(await region.getByRole("region", { name: "תוצאות החישוב" }).count(), 0);
      assert.equal(outbound, 0);
      watching = false;
      for (const target of [8000, 0, null]) {
        const plans = fixture.owner.from("event_budget_plans");
        const operation = target === null ? plans.delete() : plans.update({ amount: target });
        checked(
          await operation.eq("event_id", fixture.eventId).select("event_id").single(),
          "change plan",
        );
        await page.reload({ waitUntil: "networkidle" });
        await checkForecast(page, 0, -10257, target, 10257);
      }
    }
  } finally {
    await context.close();
  }
}

async function run(browser, premium) {
  const credentials = {
    email: "qa-advisor-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create owner",
  );
  try {
    const fixture = await seed(user.id, credentials, premium);
    for (const mobile of [true, false])
      await exercise(browser, credentials, mobile, premium, fixture);
  } finally {
    checked(await service.auth.admin.deleteUser(user.id), "delete owner");
  }
}
const browser = await chromium.launch();
try {
  await run(browser, false);
  await run(browser, true);
} finally {
  await browser.close();
}
console.log(
  "PASS Trial and Premium local advisor, desktop and mobile, reserve, savings, guest impact, vendor totals, payment permissions, forecast rounding, keyboard focus and simulator isolation",
);
