// Run after tests/local-browser-qa.mjs. See local-auth-fixture.mjs for allowed local stacks.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, chromium, webkit, account, cleanupAccounts, checked } =
  localAuthFixture(false);
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browserType = engine === "webkit" ? webkit : chromium;
let credentials;
let owner;
async function rpc(name, args) {
  return checked(await owner.rpc(name, args), name);
}
async function invite(eventId, name, size) {
  const [guest] = await rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: name,
    _group_size: size,
  });
  const [link] = await rpc("issue_guest_rsvp_link", { _guest_id: guest.id });
  assert.ok(link?.token);
  return { id: guest.id, name, path: "/rsvp/" + link.token };
}

const read = "/rest/v1/rpc/get_public_rsvp";
const submit = "/rest/v1/rpc/submit_public_rsvp_if_current";
const unavailable = "הקישור אינו זמין או שפג תוקפו";
const submission = (r) => r.url() === API_URL + submit && r.method() === "POST";

async function publicFlow(browser, eventId, mobile) {
  await rpc("set_workspace_rsvp_settings", { _event_id: eventId, _rsvp_collect_dietary: true });
  const first = await invite(eventId, "משפחת שקד", 4);
  const second = await invite(eventId, "משפחת גפן", 1);
  const ownerRow = async (guest) =>
    (await rpc("list_workspace_rsvps", { _event_id: eventId })).find(
      (row) => row.guest_id === guest.id,
    );

  // An anonymous browser gets the link only. No owner credentials or admin keys.
  const context = await browser.newContext({
    timezoneId: mobile ? "America/New_York" : "Asia/Jerusalem",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  let submissions = 0;
  let rejectNext = null;
  let pauseSubmit;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (origin === app) return route.continue();
    if (origin !== API_URL || ![read, submit].includes(pathname)) return route.abort();
    if (req.method() === "POST") {
      if (pathname === submit) {
        submissions++;
        if (pauseSubmit) await pauseSubmit.promise;
      }
      if (pathname === rejectNext) {
        rejectNext = null;
        return route.fulfill({ status: 400, json: { message: "QA_REQUEST_REJECTED" } });
      }
    }
    return route.continue();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const save = button("שמירת אישור הגעה");
  const yes = button("מגיעים");
  const no = button("לא מגיעים");
  const partial = button("חלקית");
  const count = page.getByRole("spinbutton");
  const note = page.getByLabel("הערה למארחים");
  const dietary = page.getByLabel("הערות תזונתיות");
  const saved = page.getByText(/^נשמר:/);
  const waitReady = () => save.and(page.locator(":enabled")).waitFor();
  const waitGuest = (guest) => page.getByText(guest.name, { exact: true }).waitFor();

  try {
    await page.goto(app + first.path);
    await waitGuest(first);
    assert.ok(
      await page.getByText(/8 באפריל 2027/).isVisible(),
      "The invitation keeps its calendar date abroad",
    );
    assert.ok(await save.isDisabled(), "No answer selected yet");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await partial.click();
    for (const value of ["", "0", "4", "1.5"]) {
      await count.fill(value);
      assert.ok(await save.isDisabled(), "Invalid partial count accepted: " + value);
    }
    await count.fill("2");
    await partial.click();
    assert.equal(await count.inputValue(), "2", "Reselecting partial must keep the draft count");
    await note.fill("שמחים להגיע");
    await dietary.fill("מנה טבעונית");
    pauseSubmit = Promise.withResolvers();
    await Promise.all([page.waitForRequest(submission), save.dblclick()]);
    for (const field of [yes, no, partial, count, note, dietary, save]) {
      assert.ok(await field.isDisabled(), "Prevent edits during delayed save");
    }
    pauseSubmit.resolve();
    pauseSubmit = undefined;
    await page.getByText(/^נשמר: אישרו חלקית .*2 מגיעים/).waitFor();
    await waitReady();
    assert.equal(submissions, 1, "A double click produced two requests");
    const result = await ownerRow(first);
    assert.equal(result.status, "partially_confirmed");
    assert.equal(result.confirmed_count, 2);
    assert.equal(result.note, "שמחים להגיע");
    assert.equal(result.dietary_notes, "מנה טבעונית");

    await page.reload();
    await waitGuest(first);
    assert.equal(await count.inputValue(), "2");
    await partial.click();
    assert.equal(await count.inputValue(), "2", "Reselecting partial must keep the saved count");
    assert.equal(await note.inputValue(), "שמחים להגיע");
    assert.equal(await dietary.inputValue(), "מנה טבעונית");
    await yes.click();
    await note.fill("נגיע כולנו");
    rejectNext = submit;
    await save.click();
    await page.getByText("לא הצלחנו לשמור את אישור ההגעה", { exact: true }).waitFor();
    await waitReady();
    assert.equal(rejectNext, null);
    assert.equal(await note.inputValue(), "נגיע כולנו");
    assert.equal(await saved.count(), 0);
    assert.equal((await ownerRow(first)).confirmed_count, 2);

    // The write succeeds, but the next public read fails. Keep confirmed success.
    rejectNext = read;
    await save.click();
    await page.getByText(/^נשמר: אישרו .*4 מגיעים/).waitFor();
    await waitReady();
    assert.equal(rejectNext, null);
    assert.equal(submissions, 3);
    assert.equal((await ownerRow(first)).confirmed_count, 4);
    // The reply returned by the write must be a usable new baseline even
    // if the read above failed. Confirm with another edit without reloading.
    await note.fill("נגיע כולנו יחד");
    await Promise.all([
      page.waitForResponse((r) => submission(r.request()) && r.ok()),
      save.click(),
    ]);
    await waitReady();
    assert.equal((await ownerRow(first)).note, "נגיע כולנו יחד");
    assert.equal(submissions, 4);
    await rpc("set_workspace_rsvp_settings", { _event_id: eventId, _rsvp_collect_dietary: false });
    const publicRead = page.waitForResponse(
      (r) => r.url() === API_URL + read && r.request().method() === "POST",
    );
    await page.reload();
    await waitGuest(first);
    const [prefilled] = await (await publicRead).json();
    assert.equal(prefilled.rsvp_collect_dietary, false);
    assert.equal(prefilled.dietary_notes, null, "Disabled dietary data in public response");
    assert.equal(await dietary.count(), 0);
    assert.equal(await note.inputValue(), "נגיע כולנו יחד");

    // Same document, new route. A hard navigation would discard every in-flight callback.
    await no.click();
    pauseSubmit = Promise.withResolvers();
    await Promise.all([page.waitForRequest(submission), save.click()]);
    await page.evaluate((path) => {
      history.pushState({}, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, second.path);
    await waitGuest(second);
    const response = page.waitForResponse((r) => submission(r.request()));
    pauseSubmit.resolve();
    pauseSubmit = undefined;
    const written = await response;
    assert.ok(written.ok());
    await written.finished();
    assert.equal((await ownerRow(first)).status, "declined");
    assert.equal(submissions, 5);
    assert.ok(await partial.isDisabled());
    assert.ok(await save.isDisabled());
    assert.equal(await note.inputValue(), "");
    assert.equal(await saved.count(), 0);
    assert.equal(await page.getByText("אישור ההגעה נשמר", { exact: true }).count(), 0);
    assert.equal((await ownerRow(second)).confirmed_count, null);
    await yes.click();
    await note.fill("טיוטה לפני ביטול");
    assert.ok(await rpc("revoke_guest_rsvp_link", { _guest_id: second.id }));
    const rejected = page.waitForResponse((r) => submission(r.request()));
    await save.click();
    assert.equal((await (await rejected).json()).message, "RSVP_LINK_INVALID");
    await page.getByRole("heading", { name: unavailable }).waitFor({ timeout: 2500 });
    assert.equal(await page.getByText(second.name, { exact: true }).count(), 0);
    assert.equal(await note.count(), 0);
    assert.equal(await save.count(), 0);
    assert.equal((await ownerRow(second)).confirmed_count, null);
    assert.equal(submissions, 6);
    await page.reload();
    await page.getByRole("heading", { name: unavailable }).waitFor();
    assert.equal(await page.getByText(second.name, { exact: true }).count(), 0);
    assert.equal(await save.count(), 0);
    // Expiry also applies if an invitation is left open without another click.
    const [short] = await rpc("issue_guest_rsvp_link", {
      _guest_id: second.id,
      _expires_at: new Date(Date.now() + 4500).toISOString(),
    });
    await page.goto(app + "/rsvp/" + short.token);
    await waitGuest(second);
    await yes.click();
    await page.getByRole("heading", { name: unavailable }).waitFor({ timeout: 8500 });
    assert.equal(await page.getByText(second.name, { exact: true }).count(), 0);
    assert.equal(await save.count(), 0);
    assert.equal(submissions, 6);
    assert.deepEqual(await rpc("get_public_rsvp", { _token: short.token }), []);
  } finally {
    pauseSubmit?.resolve();
    await context.close();
  }
}

async function hostEdit(browser, eventId, mobile) {
  const name = mobile ? "משפחת שמש" : "משפחת קשת";
  await rpc("set_workspace_rsvp_settings", { _event_id: eventId, _rsvp_collect_dietary: true });
  const [guest] = await rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: name,
    _group_size: 4,
  });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const hold = Promise.withResolvers();
  let writes = 0;
  try {
    await context.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== app && url.origin !== API_URL) return route.abort();
      if (
        req.method() === "POST" &&
        url.pathname === "/rest/v1/rpc/set_guest_rsvp_state_if_current"
      ) {
        writes++;
        await hold.promise;
      }
      await route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await page.getByRole("button", { name: "התחבר", exact: true }).click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Host browser login failed");
    }
    await page.goto(app + "/rsvp");
    await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").fill(name);
    await page.getByRole("button", { name: "עריכה", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "עריכת RSVP · " + name });
    const status = editor.getByRole("combobox");
    const count = editor.getByRole("spinbutton");
    const note = editor.getByRole("textbox", { name: "הערה", exact: true });
    const dietary = editor.getByRole("textbox", { name: "הערות תזונתיות", exact: true });
    const save = editor.getByRole("button", { name: "שמירה", exact: true });
    await status.selectOption("partially_confirmed");
    await count.fill("1.5");
    assert.ok(await save.isDisabled());
    assert.match(await editor.getByRole("alert").innerText(), /שלם/);
    await count.fill("2");
    await note.fill("עריכת מארחים");
    await dietary.fill("צמחוני");
    const request = page.waitForRequest(
      (r) =>
        r.method() === "POST" &&
        r.url() === API_URL + "/rest/v1/rpc/set_guest_rsvp_state_if_current",
    );
    await save.click();
    await request;
    await page.keyboard.press("Escape");
    for (const field of [status, count, note, dietary, save]) assert.ok(await field.isDisabled());
    hold.resolve();
    await editor.waitFor({ state: "hidden" });
    assert.equal(writes, 1);
    const stored = (await rpc("list_workspace_rsvps", { _event_id: eventId })).find(
      (row) => row.guest_id === guest.id,
    );
    assert.equal(stored.confirmed_count, 2);
    assert.equal(stored.note, "עריכת מארחים");
    assert.equal(stored.dietary_notes, "צמחוני");
  } finally {
    hold.resolve();
    await context.close();
  }
}

const browser = await browserType.launch();
console.log("Local QA", engine, browser.version());
try {
  credentials = await account();
  owner = credentials.client;
  const { id: eventId } = checked(
    await owner.from("events").select("id").eq("owner_id", credentials.id).single(),
    "event",
  );
  checked(
    await owner
      .from("events")
      .update({ wedding_date: "2027-04-08" })
      .eq("id", eventId)
      .select("id")
      .single(),
    "set wedding date",
  );
  for (const mobile of [true, false]) {
    await hostEdit(browser, eventId, mobile);
    await publicFlow(browser, eventId, mobile);
    console.log(
      "PASS host editing and public RSVP validation, submit, retry, masking, token switch and revocation",
      mobile ? "mobile" : "desktop",
    );
  }
} catch (error) {
  // Browser diagnostics can include complete URLs. Never print a link.
  const message = error.message
    .replace(/\/rsvp\/[^\s]+/g, "/rsvp/[redacted]")
    .replace(/[A-Za-z0-9_-]{40,}/g, "[redacted]");
  console.error(message.slice(0, 380));
  process.exitCode = 1;
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
