// node tests/local-contact-import-race.mjs <wedding-os-qa-sync directory> [Playwright root] --realtime
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the isolated sync stack");
const { API_URL, account, cleanupAccounts } = localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const psql = [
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

async function overlap(eventId, submit) {
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  const lock = spawn("docker", psql);
  const closed = once(lock, "close");
  let pending;
  try {
    lock.stdin.write(
      "begin; set local idle_in_transaction_session_timeout = '12s'; " +
        "set local statement_timeout = '5s'; " +
        "select pg_backend_pid() from public.events where id='" +
        eventId +
        "' for no key update;\n",
    );
    const [out] = await once(lock.stdout, "data", { signal: AbortSignal.timeout(6000) });
    const blocker = out.toString().trim();
    assert.match(blocker, /^\d+$/);
    pending = submit();
    // The second backend may queue behind the first instead of directly behind our lock.
    const input = `with recursive waiting(pid) as (
      select ${blocker}::integer
      union
      select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
      where a.wait_event_type='Lock' and a.query like '%import_workspace_contacts%'
    ) select count(*) - 1 from waiting;`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const n = execFileSync("docker", psql, { input, encoding: "utf8", timeout: 3000 });
      if (n.trim() === "2") return pending;
      await delay(80);
    }
    throw Error("Did not observe both contact imports waiting on the same event");
  } finally {
    lock.stdin.end("rollback;\n");
    await closed;
    await pending;
  }
}

let stage = "local accounts";
try {
  const owner = await account();
  const manager = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...scope,
    _role: "guest_manager",
    _email: manager.email,
  });
  await manager.rpc("accept_event_invitation", { _token: invite.token });
  const entries = ["נועה", "אור"].map((_first_name, i) => ({
    ...scope,
    _request_id: randomUUID(),
    _full_name: _first_name + " בדיקה",
    _first_name,
    _group_size: i + 1,
    _phone: "+972500015303",
  }));
  const submit = () =>
    Promise.allSettled(
      [owner, manager].map((user, i) =>
        user.rpc("import_workspace_contacts", { ...scope, _contacts: [entries[i]] }),
      ),
    );
  function readResponses(results) {
    return results.map((result) => {
      assert.ok(result.status === "fulfilled" && result.value.length === 1);
      return result.value[0];
    });
  }
  stage = "overlapping writes";
  const results = readResponses(await overlap(event_id, submit));
  const win = results.findIndex((row) => row.outcome === "created");
  assert.ok(win >= 0 && results[win].imported_guest_id);
  assert.ok(
    results[1 - win].outcome === "duplicate" && results[1 - win].imported_guest_id === null,
  );
  const id = results[win].imported_guest_id;
  const entry = entries[win];
  async function checkWinner() {
    const guests = await owner.rpc("list_workspace_guests", scope);
    const names = await owner.rpc("list_workspace_guest_recipient_names", scope);
    assert.equal(guests.length, 1);
    assert.equal(names.length, 1);
    assert.ok(guests[0].id === id && guests[0].phone === entry._phone);
    assert.ok(
      guests[0].full_name === entry._full_name && guests[0].group_size === entry._group_size,
    );
    assert.ok(names[0].guest_id === id && names[0].phone_snapshot === entry._phone);
    assert.ok(names[0].first_name === entry._first_name);
  }
  stage = "winner's group and greeting";
  await checkWinner();
  stage = "two independent retries";
  const retried = readResponses(await submit());
  assert.ok(retried[win].outcome === "replayed" && retried[win].imported_guest_id === id);
  assert.ok(
    retried[1 - win].outcome === "unavailable" && retried[1 - win].imported_guest_id === null,
  );
  await checkWinner();
  stage = "unchanged RSVP";
  const replies = await owner.rpc("list_workspace_rsvps", scope);
  assert.equal(replies.length, 1);
  assert.ok(
    replies[0].guest_id === id &&
      replies[0].link_active === false &&
      replies[0].sent_at === null &&
      replies[0].status === "not_sent",
  );
} catch (error) {
  throw Error("Contact race failed at " + stage + " (" + error.name + ")");
} finally {
  await cleanupAccounts();
}
console.log(
  "PASS two blocked imports, one group with matching greeting, both retries, no RSVP link",
);
