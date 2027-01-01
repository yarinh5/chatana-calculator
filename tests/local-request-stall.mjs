import assert from "node:assert/strict";

// Block the reads in both StrictMode mounts. Writes must use the browser's
// original request: route.fetch can forward an empty File from WebKit.
export async function stall(page, url, action, { commit = false, file = false } = {}) {
  const seen = Promise.withResolvers();
  const hold = () => seen.resolve(true);
  if (commit) {
    await page.evaluate((url) => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]) !== url) return original(...args);
        window.fetch = original;
        const response = await original(...args);
        return new Promise((resolve) => {
          window.releaseReply = () => resolve(response);
        });
      };
    }, url);
  } else await page.route(url, hold);
  try {
    const replied = commit ? page.waitForResponse(url) : null;
    await action();
    if (replied) {
      assert.ok((await replied).ok());
      await page.waitForFunction(() => !!window.releaseReply);
    } else assert.equal(await Promise.race([seen.promise, page.waitForTimeout(6000)]), true);
    await page.clock.fastForward(file ? 121000 : 16000);
  } finally {
    if (!commit) await page.unroute(url, hold);
    else
      await page.evaluate(() => {
        window.releaseReply?.();
        delete window.releaseReply;
      });
  }
}
