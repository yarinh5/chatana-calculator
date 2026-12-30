import assert from "node:assert/strict";

// Repeat the subscription read on return to the app, leaving all other requests intact.
export async function interruptSubscriptionRefresh(page, apiUrl, waitForPause) {
  assert.ok(["http://127.0.0.1:54321", "http://127.0.0.1:45321"].includes(apiUrl));
  const pattern = apiUrl + "/rest/v1/subscriptions*";
  let failures = 0;
  await page.route(pattern, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    failures++;
    return route.fulfill({ status: 408, json: { message: "local QA timeout" } });
  });
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  try {
    await focus();
    await waitForPause();
    assert.ok(failures > 0, "Subscription lookup must actually fail");
  } finally {
    await page.unroute(pattern);
  }
}
