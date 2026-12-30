// With tests/local-browser-qa.mjs running, pass the isolated QA directory and Playwright root.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, chromium, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const browser = await chromium.launch();
let eventId;
try {
  const owner = await account();
  const member = await account();
  const { id: eid } = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "find event",
  );
  eventId = eid;
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", eid)
      .select("id")
      .single(),
    "set local Premium",
  );
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: eid,
    _email: member.email,
    _role: "editor",
  });
  const [accepted] = await member.rpc("accept_event_invitation", { _token: invitation.token });
  const changeRole = async (role) =>
    assert.equal(
      await owner.rpc("update_event_member_role", {
        _member_id: accepted.member_id,
        _role: role,
      }),
      true,
    );
  const expense = checked(
    await owner.client
      .from("expenses")
      .insert({ event_id: eid, name: "צילום", category: "QA", price: 1000 })
      .select("id")
      .single(),
    "create expense",
  );
  const payment = checked(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id: expense.id, amount: 350 })
      .select("id")
      .single(),
    "create payment",
  );
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) => {
    if ([app, API_URL].includes(new URL(route.request().url()).origin)) return route.continue();
    return route.abort();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(member.email);
  await page.locator('input[type="password"]').fill(member.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.getByLabel("בחירת Workspace").selectOption(eid);
  await page.waitForFunction(
    ([key, id]) => localStorage.getItem(key) === id,
    ["wb-active-workspace:" + member.id, eid],
  );
  const refreshRole = async (role) => {
    await changeRole(role);
    const fetched = page.waitForResponse(
      (response) =>
        response.url().includes("/rpc/list_my_workspace_access") &&
        response.request().method() === "POST" &&
        response.ok(),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await fetched;
  };
  await page.goto(app + "/documents");
  const name = page.getByLabel("שם המסמך");
  await name.waitFor();
  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      return canvas.toDataURL().split(",")[1];
    }),
    "base64",
  );
  const rpc = (name) => API_URL + "/rest/v1/rpc/" + name;
  const form = page.locator("form").filter({ has: name });
  const submit = form.getByRole("button", { name: "שמור מסמך" });
  const retry = async () => {
    await submit.click();
    await submit.waitFor();
  };
  const prepare = async (title) => {
    await name.fill(title);
    await form
      .locator('input[type="file"]')
      .setInputFiles({ name: "qa.png", mimeType: "image/png", buffer: png });
  };
  const row = (title) =>
    page
      .locator("article")
      .filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  const list = (actor = owner) => actor.rpc("list_event_documents", { _event_id: eid });
  const begin = (id) =>
    owner.rpc("begin_event_document_upload", {
      _event_id: eid,
      _document_id: id,
      _title: "טיוטה פרטית",
      _category: "quote",
      _note: "הערת עורך",
      _file_name: "private.png",
      _file_size: png.length,
      _mime_type: "image/png",
      _vendor_id: null,
      _expense_id: null,
      _payment_id: null,
    });
  const barrier = async (pattern) => {
    const reached = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      done = Promise.withResolvers();
    await page.route(
      pattern,
      async (route) => {
        const response = await route.fetch();
        reached.resolve(response.status());
        await resume.promise;
        await route.fulfill({ response });
        done.resolve();
      },
      { times: 1 },
    );
    return {
      async wait() {
        let timer;
        try {
          const status = await Promise.race([
            reached.promise,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(Error("Expected response was not intercepted")),
                8000,
              );
            }),
          ]);
          assert.ok(status >= 200 && status < 300, "expected successful response, got " + status);
        } finally {
          clearTimeout(timer);
        }
      },
      async release() {
        resume.resolve();
        await done.promise;
      },
    };
  };
  const pending = randomUUID();
  await begin(pending);
  await button("רענן").click();
  await row("טיוטה פרטית").waitFor();
  const beforeDowngrade = await barrier(rpc("list_event_documents") + "**");
  await button("רענן").click();
  await beforeDowngrade.wait();
  await refreshRole("viewer");
  await name.waitFor({ state: "hidden" });
  await beforeDowngrade.release();
  assert.equal((await list(member)).length, 0);
  const privateRows = await row("טיוטה פרטית").count();
  assert.equal(privateRows, 0);
  assert.equal((await page.content()).includes("private.png"), false);
  await refreshRole("editor");
  await name.waitFor();
  await row("טיוטה פרטית").waitFor();
  const title = "אישור צילום";
  await prepare(title);
  const attempts = [];
  const uploadPath = API_URL + "/storage/v1/object/wedding-documents/**";
  let writes = 0;
  page.on("request", (req) => {
    if (req.method() !== "POST") return;
    if (req.url() === rpc("begin_event_document_upload"))
      attempts.push(req.postDataJSON()._document_id);
    if (req.url().startsWith(uploadPath.slice(0, -2))) writes++;
  });
  // Accept the file and finalize in Postgres, then lose both the reply and the readback.
  const gate = await barrier(uploadPath);
  const lost = [];
  const drop = async (route) => {
    const response = await route.fetch();
    lost.push(response.status());
    await route.abort();
  };
  await page.route(rpc("finalize_event_document_upload"), drop, { times: 1 });
  await page.route(rpc("list_event_documents") + "**", (route) => route.abort(), { times: 1 });
  await submit.click();
  await gate.wait();
  const locked = await name.isDisabled();
  await gate.release();
  await submit.waitFor();
  assert.deepEqual(lost, [200]);
  assert.equal((await list()).filter((r) => r.title === title && r.state === "ready").length, 1);
  // A failed subscription refetch must lock the form without replacing the selected File.
  const subUrl = API_URL + "/rest/v1/subscriptions?**";
  const offline = (route) => route.fulfill({ status: 403, json: { message: "simulated outage" } });
  await page.route(subUrl, offline);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  const unavailable = page.getByRole("alert").filter({ hasText: /לא הצלחנו לרענן את מצב המנוי/ });
  await unavailable.waitFor({ timeout: 18000 });
  assert.ok(!(await submit.isVisible()) || (await submit.isDisabled()));
  await page.unroute(subUrl, offline);
  await unavailable.getByRole("button").click();
  await name.waitFor();
  const stillSelected = await form
    .locator('input[type="file"]')
    .evaluate((input) => input.files.length);
  assert.equal(stillSelected, 1);
  assert.equal(await name.inputValue(), title);
  await retry();
  await row(title).waitFor();
  const count = (await list()).filter((r) => r.title === title).length;
  assert.equal(count, 1);
  assert.equal(attempts.length, 2);
  assert.equal(new Set(attempts).size, 1);
  assert.equal(writes, 1);
  assert.equal(await name.inputValue(), "");
  assert.ok(locked);
  console.log(
    "PASS viewer privacy, locked file, subscription recovery and one upload after lost confirmation",
  );
  // A deleted path is reserved permanently. Losing the last reply must not trap this draft.
  const deletedDraft = "שמירה אחרי מחיקה";
  await prepare(deletedDraft);
  await page.route(uploadPath, (route) => route.abort(), { times: 1 });
  await retry();
  await row(deletedDraft).waitFor();
  const deletedId = attempts.at(-1);
  await page.route(rpc("finalize_event_document_delete"), drop, { times: 1 });
  page.once("dialog", (dialog) => dialog.accept());
  await row(deletedDraft).getByRole("button", { name: "מחק" }).click();
  await row(deletedDraft).waitFor({ state: "hidden" });
  assert.equal(
    (await list()).some((doc) => doc.id === deletedId),
    false,
  );
  await retry();
  const replacement = (await list()).filter((doc) => doc.title === deletedDraft);
  assert.deepEqual(lost, [200, 200]);
  assert.equal(replacement.length, 1);
  assert.notEqual(replacement[0].id, deletedId);
  assert.equal(replacement[0].state, "ready");
  assert.equal(await name.inputValue(), "");
  console.log("PASS new path after confirmed deletion despite a lost delete response");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const expenseBox = page.getByRole("combobox", { name: /הוצאה קשורה/ });
  const paymentBox = page.getByRole("combobox", { name: /תשלום קשור/ });
  await prepare("שיוך שהשתנה");
  await expenseBox.selectOption(expense.id);
  await paymentBox.selectOption(payment.id);
  await refreshRole("event_manager");
  const clearLinks = button("הסרת שיוכים לא זמינים");
  await clearLinks.waitFor();
  assert.ok(await submit.isDisabled());
  assert.ok(!(await page.content()).includes(payment.id));
  assert.ok(!(await page.content()).includes(expense.id));
  await clearLinks.click();
  assert.equal(await name.inputValue(), "שיוך שהשתנה");
  await retry();
  const unlinked = (await list()).find((doc) => doc.title === "שיוך שהשתנה");
  assert.ok(unlinked && unlinked.expense_id === null && unlinked.payment_id === null);
  console.log("PASS role change keeps draft, hides financial details, requires explicit unlink");
  await refreshRole("editor");
  await page.setViewportSize({ width: 1366, height: 860 });
  for (const [target, label] of [
    [rpc("begin_event_document_upload"), "הזמנה"],
    [uploadPath, "קובץ"],
    [rpc("finalize_event_document_upload"), "אישור שהתקבל"],
  ]) {
    const before = attempts.length;
    const priorWrites = writes;
    await prepare(label);
    await expenseBox.selectOption(expense.id);
    await paymentBox.selectOption(payment.id);
    const priorDrops = lost.length;
    await page.route(target, drop, { times: 1 });
    await retry();
    assert.equal(lost.length, priorDrops + 1);
    assert.equal(lost.at(-1), 200);
    if (target.endsWith("finalize_event_document_upload")) {
      assert.equal(await name.inputValue(), "", "ready readback should complete the upload");
    } else {
      assert.equal(await name.inputValue(), label);
      await retry();
    }
    const saved = (await list()).filter((doc) => doc.title === label);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].state, "ready");
    assert.equal(saved[0].payment_id, payment.id);
    assert.equal(new Set(attempts.slice(before)).size, 1);
    assert.equal(writes - priorWrites, 1);
    assert.equal(await name.inputValue(), "");
    console.log("PASS lost reply at", target === uploadPath ? "Storage" : target.split("/").at(-1));
  }
  // Hold one real preview response until a newer preview was opened and closed.
  const selected = await list();
  const original = selected.find((doc) => doc.title === title);
  const show = (label) => row(label).getByRole("button", { name: "הצג" }).click();
  const object = API_URL + "/storage/v1/object/wedding-documents/" + original.object_path;
  const slow = await barrier(object);
  const oldPreview = page.waitForRequest(object);
  await show(title);
  await slow.wait();
  await show("קובץ");
  const preview = page.getByRole("dialog", { name: "תצוגת קובץ" });
  await preview.locator("img").waitFor();
  assert.ok(
    await preview.locator("img").evaluate((img) => img.decode().then(() => img.naturalWidth === 2)),
  );
  await button("סגור").click();
  await slow.release();
  // A superseded fetch may be cancelled before the browser receives the held response.
  const obsolete = await oldPreview;
  const late = await obsolete.response();
  if (late) await late.finished();
  else assert.ok(obsolete.failure());
  const downloading = page.waitForEvent("download");
  await row(title).getByRole("button", { name: "הורד" }).click();
  const file = await downloading;
  assert.equal(file.suggestedFilename(), "qa.png");
  assert.equal(await file.failure(), null);
  assert.equal(await page.getByRole("dialog").count(), 0);
  console.log("PASS latest preview wins, late response stays closed, local download");

  const old = await barrier(rpc("list_event_documents") + "**");
  await button("רענן").click();
  await old.wait();
  page.once("dialog", (dialog) => dialog.accept());
  await row(title).getByRole("button", { name: "מחק" }).click();
  await row(title).waitFor({ state: "hidden" });
  const lateRows = page.waitForResponse((r) => r.url().includes("/rpc/list_event_documents"));
  await old.release();
  await (await lateRows).finished();
  await page.getByLabel("חיפוש מסמכים").fill(title);
  await page.getByText("אין מסמכים להצגה.").waitFor();
  assert.equal(
    (await list()).some((doc) => doc.id === original.id),
    false,
  );
  const stored = checked(
    await service.storage.from("wedding-documents").list(eid),
    "verify deletion",
  );
  assert.equal(
    stored.some((entry) => entry.name === original.id),
    false,
  );
  assert.equal(await row(title).count(), 0);
  console.log("PASS stale list response cannot restore a deleted document in search");
} finally {
  let docs = [];
  try {
    await browser.close();
    if (eventId) {
      docs = checked(
        await service.from("event_documents").select("id,object_path").eq("event_id", eventId),
        "find local fixtures",
      );
      for (const doc of docs) {
        assert.equal(doc.object_path, eventId + "/" + doc.id);
        checked(
          await service.storage.from("wedding-documents").remove([doc.object_path]),
          "local Storage cleanup",
        );
      }
    }
  } finally {
    await cleanupAccounts();
  }
  if (eventId) {
    for (const doc of docs)
      checked(
        await service.rpc("complete_document_cleanup", { _object_path: doc.object_path }),
        "cleanup queue",
      );
    assert.equal(
      checked(await service.storage.from("wedding-documents").list(eventId), "check local storage")
        .length,
      0,
    );
  }
}
