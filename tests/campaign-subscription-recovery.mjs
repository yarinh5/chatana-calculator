import assert from "node:assert/strict";

// Exercise the same visibility refresh used after returning from another phone app.
export async function checkCampaignRecovery(page, apiUrl) {
  const pattern = apiUrl + "/rest/v1/subscriptions*";
  const text = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const audience = page.getByLabel("בחרו נמענים");
  const sender = page.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ });
  const before = [await text.inputValue(), await audience.inputValue(), await sender.isChecked()];
  let failures = 0;
  await page.route(pattern, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    failures++;
    return route.fulfill({ status: 408, json: { message: "local QA timeout" } });
  });
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  try {
    await focus();
    await text.waitFor({ state: "hidden", timeout: 16000 });
    assert.ok(failures > 0, "Subscription lookup must actually fail");
    assert.equal(await page.getByRole("button", { name: "שמור טיוטה", exact: true }).count(), 0);
  } finally {
    await page.unroute(pattern);
  }
  await page
    .getByRole("button", { name: "בדיקה חוזרת של המנוי", exact: true })
    .click({ timeout: 4000 });
  await text.waitFor({ timeout: 6000 });
  assert.deepEqual(
    [await text.inputValue(), await audience.inputValue(), await sender.isChecked()],
    before,
    "A failed subscription check must not reset the campaign",
  );
}
