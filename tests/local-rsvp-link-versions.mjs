// node tests/local-rsvp-link-versions.mjs <QA directory> [Playwright root] --realtime
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, account, checked, cleanupAccounts, service } = localAuthFixture(false);
assert.ok(process.argv.includes("--realtime") && API_URL === "http://127.0.0.1:45321");
const anon = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const list = "list_workspace_rsvps_with_link_id";
const change = "change_guest_rsvp_link_if_current";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
let stage = "local setup";

function conflict(result) {
  assert.equal(result.status, 409);
  assert.equal(result.error?.message, "RSVP_LINK_CHANGED");
  assert.equal(result.data, null);
}

// Legacy public submissions can hold the link before locking its guest.
// An editor holding the guest must reject a busy link without waiting for it.
async function whileLinkLocked(linkId, check) {
  assert.match(linkId, uuid);
  const db = spawn(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_wedding-os-qa-sync",
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { timeout: 15000, stdio: ["pipe", "pipe", "ignore"] },
  );
  const closed = new Promise((resolve) => db.once("close", resolve));
  const stop = new AbortController();
  db.once("error", () => stop.abort());
  db.stdin.once("error", () => stop.abort());
  try {
    const ready = once(db.stdout, "data", {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
    });
    db.stdin.write(
      "begin; set local statement_timeout = '3s'; set local idle_in_transaction_session_timeout = '9s'; " +
        "select 'held' from public.guest_rsvp_links where id = '" +
        linkId +
        "' and revoked_at is null for update;\n",
    );
    const [out] = await ready;
    assert.equal(out.toString().trim(), "held");
    await check();
    assert.equal(db.exitCode, null);
  } finally {
    db.stdin.end("rollback;\n");
    assert.equal(await closed, 0);
  }
}

try {
  const owner = await account();
  const stranger = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [group] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת עומר",
    _group_size: 2,
  });
  const guest = { _guest_id: group.id };
  const args = (_expected, _action = "issue") => ({ ...guest, _expected, _action });
  const current = async () => {
    const rows = await owner.rpc(list, event);
    assert.equal(rows.length, 1);
    const { active_link_id, ...row } = rows[0];
    assert.deepEqual([row], await owner.rpc("list_workspace_rsvps", event));
    assert.ok(!Object.keys(row).some((field) => /token|hash/i.test(field)));
    if (row.link_active) assert.match(active_link_id, uuid);
    else assert.equal(active_link_id, null);
    return { active_link_id, guest_name: row.guest_name, guest_phone: row.guest_phone };
  };
  const publicLookup = async (link, expectedName) => {
    const rows = checked(await anon.rpc("get_public_rsvp", { _token: link.token }), "public link");
    assert.equal(rows.length, expectedName ? 1 : 0);
    if (expectedName) assert.equal(rows[0].guest_name, expectedName);
  };
  const audit = async () =>
    checked(
      await service.from("guest_rsvp_events").select("action").eq("guest_id", group.id),
      "link audit",
    )
      .map((row) => row.action)
      .sort();
  const race = async (expected) => {
    const results = await Promise.all([
      owner.client.rpc(change, args(expected)),
      owner.client.rpc(change, args(expected)),
    ]);
    const winners = results.filter((result) => !result.error);
    assert.equal(winners.length, 1);
    conflict(results.find((result) => result.error));
    assert.equal(winners[0].data.length, 1);
    const [link] = winners[0].data;
    assert.equal(link.guest_id, group.id);
    assert.ok(Date.parse(link.expires_at) > Date.now());
    assert.notEqual(link.active_link_id, expected.active_link_id);
    assert.equal(link.active_link_id, (await current()).active_link_id);
    await publicLookup(link, expected.guest_name);
    return link;
  };

  stage = "empty snapshot and access checks";
  const empty = await current();
  assert.equal(empty.active_link_id, null);
  assert.equal(empty.guest_phone, null);
  assert.deepEqual(await stranger.rpc(list, event), []);
  assert.equal((await anon.rpc(list, event)).error?.code, "42501");
  assert.equal((await anon.rpc(change, args(empty))).error?.code, "42501");
  assert.equal((await stranger.client.rpc(change, args(empty))).error?.message, "ACCESS_DENIED");
  for (const action of ["delete", null]) {
    const invalid = await owner.client.rpc(change, args(empty, action));
    assert.equal(invalid.error?.message, "RSVP_LINK_INVALID_ACTION");
    assert.equal(invalid.data, null);
  }
  conflict(await owner.client.rpc(change, args(null)));
  conflict(await owner.client.rpc(change, args({ ...empty, guest_phone: undefined })));
  conflict(await owner.client.rpc(change, args(empty, "revoke")));
  assert.deepEqual(await audit(), []);

  stage = "concurrent issue";
  const original = await race(empty);
  const first = await current();
  assert.deepEqual(await audit(), ["link_created"]);
  stage = "concurrent replacement and stale revoke";
  const replacement = await race(first);
  await publicLookup(original, null);
  conflict(await owner.client.rpc(change, args(first, "revoke")));
  await publicLookup(replacement, first.guest_name);
  assert.deepEqual(await audit(), ["link_created", "link_reissued"]);

  stage = "different link with the same expiration";
  const prior = await current();
  const [sameExpiry] = await owner.rpc("issue_guest_rsvp_link", {
    ...guest,
    _expires_at: replacement.expires_at,
  });
  assert.equal(sameExpiry.expires_at, replacement.expires_at);
  assert.notEqual((await current()).active_link_id, prior.active_link_id);
  conflict(await owner.client.rpc(change, args(prior, "revoke")));
  await publicLookup(replacement, null);
  await publicLookup(sameExpiry, prior.guest_name);

  stage = "phone change and name change";
  const beforePhone = await current();
  const phone = "+12025550144";
  await owner.rpc("update_workspace_guest_details", { ...guest, _phone: phone, _side: "משותף" });
  const beforeName = await current();
  assert.deepEqual(beforeName, { ...beforePhone, guest_phone: phone });
  conflict(await owner.client.rpc(change, args(beforePhone)));
  const name = "משפחת ארז";
  await owner.rpc("update_workspace_guest_details", {
    ...guest,
    _phone: phone,
    _side: "משותף",
    _full_name: name,
  });
  const latest = await current();
  assert.deepEqual(latest, { ...beforeName, guest_name: name });
  conflict(await owner.client.rpc(change, args(beforeName)));
  await publicLookup(sameExpiry, name);
  assert.deepEqual(await audit(), ["link_created", "link_reissued", "link_reissued"]);

  stage = "concurrent public submission holding the link";
  await whileLinkLocked(latest.active_link_id, async () => {
    for (const action of ["issue", "revoke"]) {
      conflict(
        await owner.client.rpc(change, args(latest, action)).abortSignal(AbortSignal.timeout(2500)),
      );
    }
  });
  assert.deepEqual(await current(), latest);
  await publicLookup(sameExpiry, name);
  assert.deepEqual(await audit(), ["link_created", "link_reissued", "link_reissued"]);

  stage = "explicit revoke";
  const revoked = await owner.rpc(change, args(latest, "revoke"));
  assert.deepEqual(revoked, [
    { guest_id: group.id, active_link_id: null, token: null, expires_at: null },
  ]);
  assert.equal((await current()).active_link_id, null);
  conflict(await owner.client.rpc(change, args(latest)));
  await publicLookup(sameExpiry, null);
  assert.deepEqual(await audit(), [
    "link_created",
    "link_reissued",
    "link_reissued",
    "link_revoked",
  ]);
} catch {
  // Never print the response, token, guest identifiers or contact data.
  throw Error("Local RSVP link version check failed at " + stage);
} finally {
  await cleanupAccounts();
}
console.log(
  "PASS local RSVP link races, authorization, stale contact details, audit and public lookup",
);
