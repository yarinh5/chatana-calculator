// Only the disposable wedding-os-qa-sync stack. Use <directory> [Playwright root] --realtime.
// Hold a local row lock until an owner changes the permissions of a waiting editor.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, account, cleanupAccounts, service, checked } = localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const args = [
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
];

async function whileWaiting(eventId, write, revoke) {
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  const db = spawn("docker", args);
  const closed = once(db, "close");
  let request;
  try {
    db.stdin.write(
      "begin; set local idle_in_transaction_session_timeout = '15s'; " +
        "select pg_backend_pid() from public.rsvp_campaign_drafts where event_id='" +
        eventId +
        "' for update;\n",
    );
    const [out] = await once(db.stdout, "data", { signal: AbortSignal.timeout(6000) });
    const blocker = out.toString().trim();
    assert.match(blocker, /^\d+$/);
    request = Promise.resolve(write());
    for (let i = 0; i < 20; i++) {
      await delay(80);
      const waiting = execFileSync("docker", args, {
        encoding: "utf8",
        input:
          "select exists(select from pg_stat_activity where " +
          blocker +
          " = any(pg_blocking_pids(pid)) and query like '%save_workspace_rsvp_campaign_draft%');",
      }).trim();
      if (waiting === "t") {
        await revoke();
        return request;
      }
    }
    throw Error("Campaign update never waited for the QA row");
  } finally {
    db.stdin.end("rollback;\n");
    await closed;
    if (request) await request;
  }
}

try {
  const owner = await account();
  const manager = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...event,
    _role: "guest_manager",
    _email: manager.email,
  });
  await manager.rpc("accept_event_invitation", { _token: invite.token });
  const member = (await owner.rpc("list_workspace_members", event)).find(
    (row) => row.user_id === manager.id,
  );
  const setRole = async (role) =>
    assert.equal(
      await owner.rpc("update_event_member_role", { _member_id: member.member_id, _role: role }),
      true,
    );
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת בדיקה",
    _phone: "+12025550123",
    _group_size: 2,
  });
  const draft = {
    selectionKind: "manual_awaiting_only",
    category: "",
    side: "משותף",
    senderSource: "central",
    manualGuestIds: [id],
    template: "היי $שם_פרטי, נשמח לראותך $קישור",
  };
  const rpc = "save_workspace_rsvp_campaign_draft";
  const save = (version, senderSource = "couple") =>
    manager.client.rpc(rpc, {
      ...event,
      _draft: { ...draft, senderSource },
      _expected_version: version,
    });
  const load = async () => (await owner.rpc("get_workspace_rsvp_campaign_draft", event))[0];
  assert.equal(checked(await save(null, "central"), "first draft")[0].version, 1);
  const original = await load();
  assert.equal(original.draft.selectionKind, draft.selectionKind);
  const managerWrite = () => save(1);
  const demoted = await whileWaiting(event_id, managerWrite, () => setRole("viewer"));
  const denied = await managerWrite();
  assert.equal(denied.error?.code, "42501", "viewer cannot submit another save");
  assert.equal((await load()).version, 1, "waiting write modified the saved draft after downgrade");
  assert.equal(demoted.error?.code, "42501", "a waiting editor must stop when changed to viewer");
  assert.deepEqual(await load(), original);
  await setRole("guest_manager");
  const expired = await whileWaiting(event_id, managerWrite, async () => {
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: "2020-01-01",
          trial_expires_at: "2020-01-22",
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "expire QA trial",
    );
  });
  assert.equal((await load()).version, 1, "waiting write modified the saved draft after expiry");
  assert.equal(expired.error?.code, "42501", "the waiting writer must respect expiration");
  assert.deepEqual(await load(), original);
  assert.deepEqual(await manager.rpc("get_workspace_rsvp_campaign_draft", event), [original]);
  console.log(
    "PASS local campaign draft, downgrade and expiration while waiting, unchanged version and audience",
  );
} finally {
  await cleanupAccounts();
}
