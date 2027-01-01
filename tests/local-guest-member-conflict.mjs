// node tests/local-guest-member-conflict.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated wedding-os-qa-sync stack");
const { app, API_URL, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "local owner and editor";
try {
  const owner = await account();
  const editor = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...scope,
    _email: editor.email,
    _role: "editor",
  });
  const [accepted] = await editor.rpc("accept_event_invitation", { _token: invite.token });
  assert.equal(accepted.event_id, event_id);
  assert.equal(accepted.role, "editor");
  const [group] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת גפן",
    _group_size: 2,
  });
  const firstName = "רות גפן";
  const secondName = "דן גפן";
  const nameDraft = "רותי גפן";
  const accessDraft = "ליד הכניסה";
  const firstDiet = "ללא אגוזים";
  const secondDiet = "ללא חלב";
  const revisedDiet = "ללא חלב ושומשום";
  checked(
    await owner.client.from("guest_members").insert([
      { guest_id: group.id, full_name: firstName, position: 1 },
      { guest_id: group.id, full_name: secondName, position: 2 },
    ]),
    "seed members",
  );
  const read = async () =>
    (await owner.rpc("list_workspace_guest_members", scope)).sort(
      (a, b) => a.position - b.position,
    );
  const [first, second] = await read();
  async function changeDiet(member, dietary_notes) {
    const changed = checked(
      await editor.client
        .from("guest_members")
        .update({ dietary_notes })
        .eq("guest_id", group.id)
        .eq("id", member.id)
        .select("id,updated_at")
        .single(),
      "editor update",
    );
    assert.notEqual(changed.updated_at, member.updated_at);
    return changed;
  }

  stage = "open two named participants";
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.clock.install();
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/guests");
  await button(page, mobile ? "פרטים" : "פרטי קבוצה").click();
  const dialog = page.getByRole("dialog", { name: "פרטי קבוצה" });
  const names = dialog.getByLabel("שם משתתף", { exact: true });
  const notes = dialog.getByLabel("הערות תזונה", { exact: true });
  const access = dialog.getByLabel("נגישות", { exact: true });
  const save = button(dialog, "שמור משתתף");
  const remove = button(dialog, "מחק");
  const reload = button(dialog, "טעינת פרטי המשתתף העדכניים");
  const writes = [];
  const memberWrite = (request) =>
    request.url().split("?")[0] === API_URL + "/rest/v1/guest_members" &&
    ["PATCH", "DELETE"].includes(request.method());
  page.on("request", (request) => {
    if (memberWrite(request)) writes.push(request.method());
  });
  async function submit(trigger, method) {
    if (method === "DELETE") page.once("dialog", (prompt) => prompt.accept());
    const [response] = await Promise.all([
      page.waitForResponse((r) => memberWrite(r.request()) && r.request().method() === method),
      trigger.click(),
    ]);
    await response.finished();
  }
  await dialog.getByText("2 מתוך 2 משתתפים פורטו").waitFor();
  assert.equal(await names.first().inputValue(), firstName);
  assert.equal(await names.nth(1).inputValue(), secondName);
  await names.first().fill(nameDraft);
  await access.nth(1).fill(accessDraft);

  stage = "concurrent edits by the invited editor";
  const firstChange = await changeDiet(first, firstDiet);
  const secondChange = await changeDiet(second, secondDiet);
  stage = "stale save must preserve the editor's dietary notes and both revisions";
  await submit(save.first(), "PATCH");
  const unchanged = await read();
  assert.equal(unchanged[0].dietary_notes, firstDiet);
  assert.equal(unchanged[0].full_name, firstName);
  assert.equal(unchanged[0].updated_at, firstChange.updated_at);
  assert.equal(unchanged[1].updated_at, secondChange.updated_at);
  assert.equal(unchanged[1].accessibility_notes, null);
  stage = "both drafts retained, stale rows locked";
  await reload.nth(1).waitFor();
  assert.equal(await names.first().inputValue(), nameDraft);
  assert.equal(await access.nth(1).inputValue(), accessDraft);
  for (const index of [0, 1]) {
    assert.ok(await save.nth(index).isDisabled());
    assert.ok(await remove.nth(index).isDisabled());
  }
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  console.log("PASS stale save preserves both editor updates and both local drafts");

  stage = "review first member without discarding the other draft";
  await reload.first().click();
  assert.equal(await names.first().inputValue(), firstName);
  assert.equal(await notes.first().inputValue(), firstDiet);
  assert.equal(await access.nth(1).inputValue(), accessDraft);
  assert.ok(await save.nth(1).isDisabled());
  await names.first().fill(nameDraft);
  stage = "fresh update preserves remote fields and unrelated draft";
  await submit(save.first(), "PATCH");
  const [saved, other] = await read();
  assert.equal(saved.full_name, nameDraft);
  assert.equal(saved.dietary_notes, firstDiet);
  assert.equal(other.dietary_notes, secondDiet);
  assert.equal(other.updated_at, secondChange.updated_at);
  assert.equal(other.accessibility_notes, null);
  await dialog.getByRole("button", { name: "מחק", exact: true, disabled: false }).waitFor();
  assert.equal(await access.nth(1).inputValue(), accessDraft);
  assert.ok(await save.nth(1).isDisabled());
  await reload.click();
  assert.equal(await access.nth(1).inputValue(), "");
  assert.equal(await notes.nth(1).inputValue(), secondDiet);
  assert.deepEqual(writes, ["PATCH", "PATCH"]);
  console.log("PASS individual reload and fresh update preserve the second participant");

  stage = "stale deletion after a second remote edit";
  const thirdChange = await changeDiet(other, revisedDiet);
  await submit(remove.nth(1), "DELETE");
  const afterDelete = await read();
  assert.equal(afterDelete.length, 2);
  assert.equal(afterDelete[1].updated_at, thirdChange.updated_at);
  assert.equal(afterDelete[1].dietary_notes, revisedDiet);
  await reload.waitFor();
  assert.ok(await remove.nth(1).isDisabled());
  await reload.click();
  assert.equal(await notes.nth(1).inputValue(), revisedDiet);
  stage = "confirmed deletion after reviewing current data";
  const giftList = API_URL + "/rest/v1/rpc/list_guest_gifts*";
  const waiting = Promise.withResolvers();
  const hold = async (route) => {
    await waiting.promise;
    await route.abort().catch(() => {});
  };
  await page.route(giftList, hold);
  const giftRefresh = page.waitForRequest(giftList);
  await submit(remove.nth(1), "DELETE");
  await giftRefresh;
  await dialog.getByText("1 מתוך 2 משתתפים פורטו").waitFor();
  assert.deepEqual(await read(), [saved]);
  assert.deepEqual(writes, ["PATCH", "PATCH", "DELETE", "DELETE"]);
  stage = "confirmed delete can be closed while the separate gift list is still loading";
  try {
    await dialog.getByRole("button", { name: "מחק", exact: true, disabled: false }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    stage = "interrupted gift refresh offers a retry after the deadline";
    await page.clock.fastForward(16000);
    await button(page, "רעננו את המתנות").waitFor({ timeout: 3500 });
  } finally {
    waiting.resolve();
    await page.unroute(giftList, hold);
  }
  const [retried] = await Promise.all([
    page.waitForResponse(giftList),
    button(page, "רעננו את המתנות").click(),
  ]);
  assert.ok(retried.ok());
  await button(page, "רעננו את המתנות").waitFor({ state: "hidden" });
  console.log("PASS interrupted gift refresh does not hold the dialog or block a manual retry");
  console.log("PASS stale deletion blocked and reviewed deletion removes only its target");
} catch (error) {
  const line = error.stack?.match(/local-guest-member-conflict\.mjs:(\d+)/)?.[1];
  throw Error(
    "Member conflict failed during " + stage + " (" + error.name + ", line " + line + ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
