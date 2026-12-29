import assert from "node:assert/strict";
import { interruptSubscriptionRefresh } from "./subscription-refresh-timeout.mjs";

// Exercise the same visibility refresh used after returning from another phone app.
export async function checkCampaignRecovery(page, apiUrl) {
  const text = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const audience = page.getByLabel("בחרו נמענים");
  const sender = page.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ });
  const before = [await text.inputValue(), await audience.inputValue(), await sender.isChecked()];
  await interruptSubscriptionRefresh(page, apiUrl, () =>
    text.waitFor({ state: "hidden", timeout: 16000 }),
  );
  assert.equal(await page.getByRole("button", { name: "שמור טיוטה", exact: true }).count(), 0);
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
