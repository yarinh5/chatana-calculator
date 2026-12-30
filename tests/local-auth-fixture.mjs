// Test accounts and mail stay on the allowlisted local stacks. Do not log URLs or secrets.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

export function localAuthFixture(confirmationTest) {
  const sync = !confirmationTest && process.argv.includes("--realtime");
  const [, , directory, packageRoot] = process.argv.filter(
    (arg) => arg !== "--webkit" && arg !== "--realtime",
  );
  const project = confirmationTest
    ? "wedding-os-qa-auth"
    : sync
      ? "wedding-os-qa-sync"
      : "wedding-os-qa";
  if (
    !directory ||
    /^project_id\s*=\s*"([^"]+)"\s*$/m.exec(
      readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
    )?.[1] !== project
  )
    throw Error("Select the isolated " + project + " workspace");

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
  const { API_URL, ANON_KEY, PUBLISHABLE_KEY, SERVICE_ROLE_KEY, MAILPIT_URL } = localKeys();
  if (
    API_URL !== (confirmationTest || sync ? "http://127.0.0.1:45321" : "http://127.0.0.1:54321") ||
    !ANON_KEY ||
    !SERVICE_ROLE_KEY ||
    (confirmationTest && MAILPIT_URL !== "http://127.0.0.1:45324")
  )
    throw Error("Local keys required");

  const app = "http://127.0.0.1:8097";
  const options = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
  };
  const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
  const require = createRequire(
    packageRoot ? resolve(packageRoot, "package.json") : import.meta.url,
  );
  const { chromium, webkit } = require("playwright");

  const created = [];
  function checked({ error, data }, action) {
    if (error)
      throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
    return data;
  }
  async function account() {
    const email = "qa-workspace-join-" + randomUUID() + "@example.test";
    const password = randomUUID() + randomUUID();
    const { user } = checked(
      await service.auth.admin.createUser({ email, password, email_confirm: true }),
      "create user",
    );
    created.push(user.id);
    const client = createClient(API_URL, ANON_KEY, options);
    checked(await client.auth.signInWithPassword({ email, password }), "sign in");
    return {
      id: user.id,
      email,
      password,
      client,
      async rpc(name, args) {
        return checked(await client.rpc(name, args), name);
      },
    };
  }

  async function readLink(email, path) {
    if (!confirmationTest || !email.endsWith("@example.test"))
      throw Error("Local confirmation required");
    let messageId;
    try {
      const mailApi = MAILPIT_URL + "/api/v1";
      const until = Date.now() + 5000;
      while (!messageId && Date.now() < until) {
        const mailbox = await fetch(
          mailApi + "/search?query=" + encodeURIComponent("to:" + email),
          {
            redirect: "error",
          },
        );
        const { messages } = await mailbox.json();
        messageId = messages.find((m) => m.To.some((to) => to.Address === email))?.ID;
        if (!messageId) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(messageId);
      const message = await (
        await fetch(mailApi + "/message/" + encodeURIComponent(messageId), { redirect: "error" })
      ).json();
      const url = new URL(message.HTML.match(/href="([^"]+)"/i)[1].replaceAll("&amp;", "&"));
      assert.ok(url.origin === API_URL && url.pathname === "/auth/v1/verify");
      assert.ok(url.searchParams.get("redirect_to") === app + path);

      return url.href;
    } finally {
      if (messageId) {
        const cleanup = await fetch(MAILPIT_URL + "/api/v1/messages", {
          method: "DELETE",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ IDs: [messageId] }),
        });
        assert.ok(cleanup.ok, "Local mail cleanup failed");
      }
    }
  }

  async function cleanupAccounts() {
    // Removing collaborators first allows the event owner's cascade.
    let failed = false;
    for (const id of created.reverse()) {
      try {
        checked(await service.auth.admin.deleteUser(id), "cleanup");
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Local Auth cleanup failed");
  }
  return {
    API_URL,
    ANON_KEY,
    PUBLISHABLE_KEY,
    app,
    service,
    chromium,
    webkit,
    created,
    checked,
    account,
    readLink,
    cleanupAccounts,
  };
}
