// node --experimental-strip-types tests/local-rsvp-conflicts-api.mjs <QA directory> [Playwright root] [--realtime]
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { expectedRsvpReply } from "../src/lib/rsvp.ts";

const { API_URL, ANON_KEY, account, checked, cleanupAccounts, service } = localAuthFixture(false);
const anon = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const manual = "set_guest_rsvp_state_if_current";
const submit = "submit_public_rsvp_if_current";
function conflict(result) {
  assert.equal(result.status, 409);
  assert.equal(result.error?.message, "RSVP_REPLY_CHANGED");
  assert.equal(result.data, null);
}

try {
  const owner = await account();
  const stranger = await account();
  const [workspace] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: workspace.event_id };
  const [group] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת הדס",
    _group_size: 4,
  });
  const guest = { _guest_id: group.id };
  const [{ token: _token }] = await owner.rpc("issue_guest_rsvp_link", guest);
  const current = async () => (await owner.rpc("list_workspace_rsvps", event))[0];
  const publicForm = async () => {
    const [row] = checked(await anon.rpc("get_public_rsvp", { _token }), "read link");
    return expectedRsvpReply(row, row.rsvp_collect_dietary);
  };
  const audit = async () =>
    checked(
      await service.from("guest_rsvp_events").select("action").eq("guest_id", group.id),
      "audit",
    ).length;
  const hostArgs = {
    ...guest,
    _expected: expectedRsvpReply(await current(), false),
    _status: "confirmed",
    _confirmed_count: 4,
  };
  const publicArgs = { _token, _expected: await publicForm(), _confirmed_count: 2 };
  const before = await audit();
  assert.equal((await stranger.client.rpc(manual, hostArgs)).error?.message, "ACCESS_DENIED");
  assert.equal((await anon.rpc(manual, hostArgs)).error?.code, "42501");
  conflict(await anon.rpc(submit, { ...publicArgs, _expected: null }));
  assert.equal(await audit(), before);
  const simultaneous = await Promise.all([
    owner.client.rpc(manual, hostArgs),
    anon.rpc(submit, publicArgs),
  ]);
  const winner = simultaneous.findIndex((result) => !result.error);
  assert.ok(winner >= 0);
  conflict(simultaneous[1 - winner]);
  assert.equal((await current()).confirmed_count, winner === 0 ? 4 : 2);
  assert.equal(await audit(), before + 1, "Only the winning reply is audited");

  const mode = (enabled) =>
    owner.rpc("set_workspace_rsvp_settings", { ...event, _rsvp_collect_dietary: enabled });
  const oldMode = await publicForm();
  await mode(true);
  conflict(await anon.rpc(submit, { ...publicArgs, _expected: oldMode }));
  const visible = await publicForm();
  checked(
    await anon.rpc(submit, {
      ...publicArgs,
      _expected: visible,
      _dietary_notes: "טבעוני",
      _note: "נגיע",
    }),
    "change notes",
  );
  const first = await publicForm();
  checked(
    await anon.rpc(submit, { ...publicArgs, _expected: first, _dietary_notes: "ללא גלוטן" }),
    "dietary only",
  );
  conflict(await anon.rpc(submit, { ...publicArgs, _expected: first }));
  const second = await publicForm();
  checked(
    await anon.rpc(submit, { ...publicArgs, _expected: second, _note: "נהיה שם" }),
    "note only",
  );
  conflict(await anon.rpc(submit, { ...publicArgs, _expected: second }));
  await mode(false);
  const hidden = await publicForm();
  assert.equal(hidden.dietary_notes, null);
  assert.equal(expectedRsvpReply(await current(), false).dietary_notes, null);
  assert.deepEqual(Object.keys(hidden).sort(), [
    "confirmed_count",
    "dietary_notes",
    "group_size",
    "note",
    "rsvp_collect_dietary",
    "status",
  ]);
  await owner.rpc("update_workspace_guest_details", {
    ...guest,
    _full_name: group.full_name,
    _group_size: 5,
  });
  conflict(await anon.rpc(submit, { ...publicArgs, _expected: hidden }));
  const [saved] = checked(
    await anon.rpc(submit, { ...publicArgs, _expected: await publicForm() }),
    "fresh after resize",
  );
  assert.equal(saved.dietary_notes, null);
  await owner.rpc("set_guest_rsvp_state", { ...guest, _status: "not_sent" });
  const waiting = await publicForm();
  await owner.rpc("mark_guest_rsvp_contact", { ...guest, _contact_type: "contact" });
  checked(
    await anon.rpc(submit, { ...publicArgs, _expected: waiting }),
    "new contact does not invalidate guest answer",
  );
  const valid = await publicForm();
  const beforeExpiry = await audit();
  checked(
    await service
      .from("subscriptions")
      .update({
        trial_started_at: new Date(Date.now() - 22 * 86400000).toISOString(),
        trial_expires_at: new Date(Date.now() - 86400000).toISOString(),
      })
      .eq("event_id", workspace.event_id)
      .select("event_id")
      .single(),
    "expire local trial",
  );
  const expired = await anon.rpc(submit, { ...publicArgs, _expected: valid, _confirmed_count: 3 });
  assert.equal(expired.error?.message, "RSVP_SUBSCRIPTION_EXPIRED");
  const denied = await owner.client.rpc(manual, {
    ...hostArgs,
    _expected: expectedRsvpReply(await current(), false),
  });
  assert.equal(denied.error?.message, "RSVP_READ_ONLY");
  assert.equal(await audit(), beforeExpiry);
  await owner.rpc("revoke_guest_rsvp_link", guest);
  assert.equal((await anon.rpc(submit, publicArgs)).error?.message, "RSVP_LINK_INVALID");
  console.log(
    "PASS one concurrent winner, access, audit, notes, dietary mode, size, contact, expiry, revoked link",
  );
} finally {
  await cleanupAccounts();
}
