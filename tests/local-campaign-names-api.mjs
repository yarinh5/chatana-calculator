// node tests/local-campaign-names-api.mjs <wedding-os-qa directory>
// Uses an explicit local row lock to check access revocation during a write.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory] = process.argv;
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

function localKeys() {
  try {
    const status = execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(status);
  } catch {
    throw Error("Unable to read local Supabase status");
  }
}
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");

const options = {
  auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const url = API_URL,
  anonKey = ANON_KEY,
  admin = createClient(url, SERVICE_ROLE_KEY, options);
const createdUsers = [];
function expectSuccess(result, label) {
  assert.equal(result.error, null, label + " " + (result.error?.code ?? ""));
  return result.data;
}
async function makeUser(label) {
  const email = `qa-wedding-os-${label}-${randomUUID()}@example.invalid`;
  const password = randomUUID() + randomUUID();
  const created = expectSuccess(
    await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: `QA ${label}` },
    }),
    `create ${label}`,
  );
  createdUsers.push(created.user.id);
  const client = createClient(url, anonKey, options);
  expectSuccess(await client.auth.signInWithPassword({ email, password }), `sign in ${label}`);
  const event = expectSuccess(
    await client.from("events").select("id").eq("owner_id", created.user.id).single(),
    `event ${label}`,
  );
  return { client, email, password, eventId: event.id, userId: created.user.id };
}

const save = (user, id, changes) =>
  user.client.rpc("save_workspace_recipient_names", { _event_id: id, _changes: changes });
async function checkRevocation(owner, manager) {
  const eventId = owner.eventId,
    phone = "+972501111001";
  const [guest] = expectSuccess(
    await owner.client.rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: "Synthetic",
      _phone: phone,
      _group_size: 1,
    }),
    "create guest",
  );
  const change = [
    { guest_id: guest.id, expected_phone: phone, expected_name: null, first_name: "Dana" },
  ];
  const denied = async (user) =>
    assert.equal((await save(user, eventId, change)).error?.code, "42501");
  await denied({ client: createClient(url, anonKey, options) });
  await denied(manager);
  const [inv] = expectSuccess(
    await owner.client.rpc("create_event_invitation", {
      _event_id: eventId,
      _role: "viewer",
      _email: manager.email,
    }),
    "invite",
  );
  expectSuccess(
    await manager.client.rpc("accept_event_invitation", { _token: inv.token }),
    "accept",
  );
  const member = expectSuccess(
    await owner.client.rpc("list_workspace_members", { _event_id: eventId }),
    "member",
  ).find((r) => r.user_id === manager.userId);
  await denied(manager);
  expectSuccess(
    await owner.client.rpc("update_event_member_role", {
      _member_id: member.member_id,
      _role: "event_manager",
    }),
    "promote",
  );
  expectSuccess(
    await admin.from("profiles").update({ is_active: false }).eq("id", manager.userId),
    "suspend",
  );
  await denied(manager);
  expectSuccess(
    await admin.from("profiles").update({ is_active: true }).eq("id", manager.userId),
    "restore",
  );
  assert.match(guest.id, /^[0-9a-f-]{36}$/);
  const args = [
    "exec",
    "-i",
    "supabase_db_wedding-os-qa",
    "psql",
    "-X",
    "-qAt",
    "-U",
    "postgres",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
  ];
  const lock = spawn("docker", args),
    closed = once(lock, "close");
  let pending,
    waiting = false;
  try {
    lock.stdin.write(
      "begin;select id from public.guests where id='" + guest.id + "' for update;\n",
    );
    const [out] = await once(lock.stdout, "data");
    assert.equal(out.toString().trim(), guest.id);
    pending = Promise.resolve(save(manager, eventId, change));
    for (let n = 0; n < 15; n++) {
      await new Promise((r) => setTimeout(r, 90));
      if (
        execFileSync("docker", args, {
          input:
            "select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%save_workspace_recipient_names%';",
          encoding: "utf8",
        }).trim() !== "0"
      ) {
        waiting = true;
        break;
      }
    }
    assert.ok(waiting, "approver must actually be waiting for the lock");
    assert.equal(
      expectSuccess(
        await owner.client.rpc("remove_event_member", { _member_id: member.member_id }),
        "revoke",
      ),
      true,
    );
  } finally {
    lock.stdin.end("rollback;\n");
    await closed;
  }
  const result = await pending;
  const names = expectSuccess(
    await owner.client.rpc("list_workspace_guest_recipient_names", { _event_id: eventId }),
    "owner read",
  );

  assert.equal(result.error?.code, "42501");
  assert.equal(names.length, 0);
  console.log("PASS anon, unrelated, viewer, suspended, revoke during row lock");
}
async function checkBatch(owner, manager) {
  const eid = owner.eventId;
  const guests = Array.from({ length: 1250 }, (_, i) => ({
    event_id: eid,
    id: randomUUID(),
    full_name: "QA Guest " + i,
    phone: "+97250" + (1000000 + i),
    group_size: 1,
  }));
  expectSuccess(
    await owner.client.from("guests").insert(guests),
    "insert local synthetic recipients",
  );
  const recipients = guests.map((row) => ({
    guest_id: row.id,
    expected_phone: row.phone,
    expected_name: null,
    first_name: "Dana",
  }));
  const write = (changes) =>
    owner.client.rpc("save_workspace_recipient_names", { _event_id: eid, _changes: changes });
  const [a, b] = recipients;
  for (const changes of [
    null,
    {},
    [],
    [a, a],
    [a, null],
    [a, { ...b, first_name: "" }],
    [a, { ...b, expected_name: undefined }],
    [a, { ...b, first_name: "123" }],
  ]) {
    assert.equal((await write(changes)).error?.code, "22023");
  }
  const [other] = expectSuccess(
    await manager.client.rpc("create_workspace_guest", {
      _event_id: manager.eventId,
      _full_name: "Other",
      _phone: b.expected_phone,
      _group_size: 1,
    }),
    "foreign guest",
  );
  for (const invalid of [
    { ...b, expected_name: "old" },
    { ...b, expected_phone: a.expected_phone },
    { ...b, guest_id: other.id },
  ]) {
    assert.equal((await write([a, invalid])).error?.code, "PT409");
  }
  assert.deepEqual(
    expectSuccess(
      await owner.client.rpc("list_workspace_guest_recipient_names", { _event_id: eid }),
      "no partial write",
    ),
    [],
  );
  const start = Date.now();
  const result = await write(recipients);
  const elapsed = Date.now() - start;
  assert.equal(expectSuccess(result, "bulk save"), 1250);
  let res = await owner.client
    .rpc("list_workspace_guest_recipient_names", { _event_id: eid }, { count: "exact" })
    .order("guest_id")
    .range(1000, 1249);
  assert.equal(res.count, 1250);
  assert.equal(res.data.length, 250);
  const changed = (name) =>
    recipients.map((row) => ({ ...row, first_name: name, expected_name: "Dana" }));
  const concurrent = await Promise.all([write(changed("Maya")), write(changed("Dina").reverse())]);
  const winner = concurrent.find((item) => !item.error);
  assert.equal(winner?.data, 1250);
  assert.equal(concurrent.find((item) => item.error)?.error?.code, "PT409");
  const names = expectSuccess(
    await admin
      .from("guest_recipient_names")
      .select("first_name", { count: "exact" })
      .eq("event_id", eid)
      .limit(1),
    "winning name",
  );
  const { count } = await admin
    .from("guest_recipient_names")
    .select("guest_id", { count: "exact", head: true })
    .eq("event_id", eid)
    .eq("first_name", names[0].first_name);
  assert.equal(count, 1250);
  console.log({
    saved: result.data,
    elapsed,
    followup: [winner?.data, "PT409"],
    sameNameCount: count,
  });
  expectSuccess(
    await admin
      .from("subscriptions")
      .update({ trial_expires_at: new Date(Date.now() - 86400000).toISOString() })
      .eq("event_id", eid),
    "expire",
  );
  assert.equal((await write([{ ...a, expected_name: names[0].first_name }])).error?.code, "42501");
  console.log(
    "PASS invalid and mixed arrays, foreign guest, stale phone, 1250 concurrent updates, expired",
  );
}
try {
  const owner = await makeUser("owner"),
    manager = await makeUser("manager");
  await checkRevocation(owner, manager);
  await checkBatch(owner, manager);
} finally {
  const cleanupErrors = [];
  for (const id of createdUsers.reverse()) {
    const result = await admin.auth.admin.deleteUser(id);
    if (result.error) cleanupErrors.push(result.error.code);
  }
  assert.deepEqual(cleanupErrors, []);
}
