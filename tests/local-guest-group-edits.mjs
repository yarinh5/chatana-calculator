// node tests/local-guest-group-edits.mjs <local QA directory> [playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
const { account, app, API_URL, checked, chromium, webkit, cleanupAccounts, service } =
  localAuthFixture(false);
const original = "+972501000491",
  corrected = "+972501000492";
let browser;
try {
  const owner = await account(),
    partner = await account();
  const [{ event_id: _event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id };
  const [group] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת הדר",
    _group_size: 4,
    _phone: original,
  });
  const guest = { _guest_id: group.id };
  const details = { ...guest, _group_size: 2, _full_name: group.full_name, _phone: original };
  const read = async () => (await owner.rpc("list_workspace_guests", event))[0];
  await owner.rpc("set_guest_rsvp_state", {
    ...guest,
    _confirmed_count: 1,
    _status: "partially_confirmed",
  });
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", _event_id)
      .select("event_id")
      .single(),
    "premium",
  );
  await owner.rpc("set_workspace_guest_reception", {
    ...guest,
    ...event,
    _expected_updated_at: (await read()).updated_at,
    _arrived_count: 3,
  });
  const changePhone = async () => {
    await owner.rpc("update_workspace_guest_details", {
      ...details,
      _group_size: 4,
      _phone: corrected,
    });
    await owner.rpc("set_workspace_guest_recipient_name", {
      ...event,
      ...guest,
      _expected_phone: corrected,
      _first_name: "שני",
    });
  };
  const names = () => owner.rpc("list_workspace_guest_recipient_names", event);
  const save = "save_workspace_guest_details";
  const next = async () => {
    const row = await read();
    return { ...details, ...event, _phone: row.phone, _expected_updated_at: row.updated_at };
  };
  const denied = async (request, code) => {
    const { error } = await request;
    assert.equal(error?.code, code);
    assert.equal(error.details, null);
  };
  const before = await next();
  await denied(partner.client.rpc(save, before), "42501");
  const [invite] = await owner.rpc("create_event_invitation", {
    ...event,
    _role: "guest_manager",
    _email: partner.email,
  });
  await partner.rpc("accept_event_invitation", { _token: invite.token });
  await denied(
    partner.client.rpc(save, {
      ...before,
      _event_id: (await partner.rpc("list_my_workspace_access")).find(
        (row) => row.event_id !== _event_id,
      ).event_id,
    }),
    "42501",
  );
  const gift = await owner.rpc("set_workspace_guest_reception", {
    ...event,
    ...guest,
    _expected_updated_at: before._expected_updated_at,
    _gift_amount: 318,
    _payment_method: "מזומן",
  });
  assert.equal(gift[0].gift_amount, 318);
  const current = await next();
  for (const request of [
    owner.client.rpc("update_workspace_guest_details", details),
    partner.client.rpc(save, current),
    owner.client.from("guests").update({ group_size: 2 }).eq("id", group.id),
    owner.client.from("guests").update({ arrived_count: -1 }).eq("id", group.id),
    owner.client.rpc("update_workspace_guest_attendance", {
      ...guest,
      _arrived: true,
      _arrived_count: 5,
    }),
  ])
    await denied(request, "PT409");
  assert.equal((await read()).group_size, 4);
  const contenders = await Promise.all(
    ["עורך א", "עורך ב"].map((_notes) =>
      partner.client.rpc(save, { ...current, _group_size: 4, _notes }),
    ),
  );
  assert.deepEqual(contenders.map((r) => r.status).sort(), [200, 409]);
  const masked = contenders.find((r) => !r.error).data[0];
  assert.equal(masked.can_view_gifts, false);
  assert.equal(masked.gift_amount, null);
  assert.equal(masked.payment_method, null);
  assert.equal(contenders.find((r) => r.error).error.message, "GUEST_DETAILS_CONFLICT");
  console.log("PASS arrival bounds, permission scope, guest manager masking and serialized writes");
  if (!process.argv.includes("--api-only")) {
    const mobile = process.argv.includes("--webkit");
    browser = await (mobile ? webkit : chromium).launch();
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321|54321)\/)/, (ws) =>
      ws.close(),
    );
    await context.route("**/*", (route) =>
      [API_URL, app].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    await button(page, mobile ? "פרטים" : "פרטי קבוצה").click();
    const dialog = page.getByRole("dialog", { name: "פרטי קבוצה" });
    const size = dialog.getByLabel("מספר מוזמנים");
    const phone = dialog.getByLabel("טלפון", { exact: true });
    const submit = button(dialog, "שמור פרטי קבוצה");
    const writes = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/rpc/" + save) && request.method() === "POST")
        writes.push(request.postDataJSON()._expected_updated_at);
    });
    await size.fill("2");
    await dialog.getByRole("alert").filter({ hasText: "כבר הגיעו 3" }).waitFor();
    assert.ok(await submit.isDisabled());
    assert.equal(writes.length, 0);
    await size.fill("3");
    await changePhone();
    const response = async () => {
      const [r] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith("/rpc/" + save) && r.request().method() === "POST",
        ),
        submit.click(),
      ]);
      return r.status();
    };
    assert.equal(await response(), 409);
    const reload = button(dialog, "ויתור על הטיוטה וטעינת הפרטים העדכניים");
    await reload.waitFor();
    assert.equal(await size.inputValue(), "3");
    assert.equal(await phone.inputValue(), original);
    assert.ok(await submit.isDisabled());
    assert.equal((await read()).phone, corrected);
    const [name] = await names();
    assert.equal(name.first_name, "שני");
    await reload.click();
    await reload.waitFor({ state: "hidden" });
    assert.equal(await phone.inputValue(), corrected);
    assert.equal(await size.inputValue(), "4");
    await size.fill("3");
    assert.equal(await response(), 200);
    const changed = await read();
    assert.equal(changed.group_size, 3);
    assert.equal(changed.arrived_count, 3);
    await dialog.getByLabel("שם קבוצה *").fill("משפחת הדר המעודכנת");
    assert.equal(await response(), 200);
    const final = await read();
    assert.equal(final.full_name, "משפחת הדר המעודכנת");
    assert.equal(final.phone, corrected);
    assert.equal(final.gift_amount, 318);
    assert.equal(final.arrived_count, 3);
    assert.deepEqual(await names(), [name]);
    assert.equal((await owner.rpc("list_workspace_rsvps", event))[0].confirmed_count, 1);
    assert.equal(writes.length, 3);
    assert.equal(writes.at(-1), changed.updated_at);
    console.log(
      "PASS",
      browser.browserType().name(),
      "resize 4 to 2 blocked, draft retained, corrected phone, greeting, 3 arrivals and gift preserved over two saves",
    );
  }
  // Downgrading must preserve past check-ins without blocking ordinary guest edits.
  const day = 86400000;
  async function trial(daysLeft) {
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "trial",
          premium_started_at: null,
          premium_expires_at: null,
          trial_started_at: new Date(Date.now() - 20 * day).toISOString(),
          trial_expires_at: new Date(Date.now() + daysLeft * day).toISOString(),
        })
        .eq("event_id", _event_id)
        .select("event_id")
        .single(),
      "change trial expiry",
    );
  }
  await trial(1);
  const [trialRow] = await owner.rpc(save, { ...(await next()), _group_size: 4 });
  assert.equal(trialRow.arrived_count, 3);
  assert.equal(trialRow.gift_amount, 318);
  const draft = await next();
  await denied(owner.client.rpc(save, draft), "PT409");
  await trial(-1);
  await denied(owner.client.rpc(save, { ...draft, _group_size: 3 }), "42501");
  assert.equal((await read()).group_size, 4);
  console.log("PASS Trial group edit preserves attendance, expired workspace is read only");
} finally {
  try {
    await browser?.close();
  } finally {
    await cleanupAccounts();
  }
}
