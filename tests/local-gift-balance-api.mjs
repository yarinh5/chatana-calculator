// node tests/local-gift-balance-api.mjs <wedding-os-qa directory>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const directory = process.argv[2];
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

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
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");

const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const anon = createClient(API_URL, ANON_KEY, options);
const users = [];

function checked({ error, data }, label) {
  if (error) throw Error(label + " failed (" + (error.code ?? error.status ?? "unknown") + ")");
  return data;
}
async function account() {
  const email = "qa-gift-balance-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create local user",
  );
  const client = createClient(API_URL, ANON_KEY, options);
  const fixture = { id: user.id, client, email };
  users.push(fixture);
  checked(await client.auth.signInWithPassword({ email, password }), "local sign in");
  fixture.eventId = checked(
    await client.from("events").select("id").eq("owner_id", user.id).single(),
    "own event",
  ).id;
  return fixture;
}
async function invite(owner, peer, role) {
  const [invitation] = checked(
    await owner.client.rpc("create_event_invitation", {
      _event_id: owner.eventId,
      _email: peer.email,
      _role: role,
    }),
    "invite " + role,
  );
  const [member] = checked(
    await peer.client.rpc("accept_event_invitation", { _token: invitation.token }),
    "accept " + role,
  );
  assert.ok(member.event_id === owner.eventId && member.role === role && member.member_id);
  return member.member_id;
}
async function plan(owner, status) {
  const premium = status.startsWith("premium");
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: premium ? "premium" : "trial",
        trial_started_at: day(-30),
        trial_expires_at: day(status === "trial_active" ? 1 : -9),
        premium_started_at: premium ? day(-7) : null,
        premium_expires_at: premium ? day(status === "premium_active" ? 1 : -1) : null,
      })
      .eq("event_id", owner.eventId)
      .select("event_id")
      .single(),
    "change fixture plan",
  );
  assert.equal(
    checked(
      await owner.client.rpc("subscription_status", {
        _event_id: owner.eventId,
      }),
      "verify fixture plan",
    ),
    status,
  );
}

// Calendar days in Israel, independent of the machine timezone and of local DST transitions.
const today = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const date = (offset) =>
  new Date(Date.parse(today + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
const yesterday = date(-1);
const tomorrow = date(1);

const balance = (client, eventId) => client.rpc("get_event_gift_balance", { _event_id: eventId });
async function denied(client, eventId, label) {
  const { error, data } = await balance(client, eventId);
  assert.ok(error?.code === "42501" && data === null, label);
}
async function verify(client, eventId, totals, payments = [null, null]) {
  const [recorded, received, pending, future, undated] = totals;
  const rows = checked(await balance(client, eventId), "read balance");
  assert.equal(rows.length, 1, "one aggregate per workspace");
  const { event_id, ...row } = rows[0];
  assert.ok(event_id === eventId, "requested workspace");
  assert.deepEqual(row, {
    as_of: today,
    recorded_agorot: recorded,
    received_agorot: received,
    pending_checks_agorot: pending,
    future_gifts_agorot: future,
    undated_agorot: undated,
    paid_agorot: payments[0],
    future_payments_agorot: payments[1],
  });
  assert.equal(
    row.recorded_agorot,
    row.received_agorot + row.pending_checks_agorot + row.future_gifts_agorot,
  );
}
async function guest(owner) {
  const [row] = checked(
    await owner.client.rpc("create_workspace_guest", {
      _event_id: owner.eventId,
      _full_name: "QA gifts",
      _group_size: 2,
    }),
    "group",
  );
  return row;
}
async function gift(owner, group, amount, method, received, fields = {}, existing = null) {
  const [saved] = checked(
    await owner.client.rpc("save_guest_gift", {
      _event_id: owner.eventId,
      _guest_id: group.id,
      _gift_id: existing?.id ?? null,
      _expected_version: existing?.version ?? null,
      _amount: amount,
      _payment_method: method,
      _received_on: received,
      _member_id: fields.member ?? null,
      _check_due_on: fields.due ?? null,
      _deposit_status:
        method === "צ'ק" ? (fields.deposited ? "deposited" : "pending") : "not_applicable",
      _deposited_on: fields.deposited ?? null,
      _notes: null,
    }),
    "save gift",
  );
  assert.ok(
    saved.id && (!existing || (saved.id === existing.id && saved.version === existing.version + 1)),
  );
  return saved;
}
async function expense(owner) {
  return checked(
    await owner.client
      .from("expenses")
      .insert({
        event_id: owner.eventId,
        name: "QA cost",
        category: "QA",
        price: 500,
      })
      .select("id")
      .single(),
    "create expense",
  ).id;
}
async function payment(owner, expenseId, amount, paymentDate) {
  return checked(
    await owner.client
      .from("expense_payments")
      .insert({
        expense_id: expenseId,
        amount,
        payment_date: paymentDate,
      })
      .select("id")
      .single(),
    "create payment",
  ).id;
}

try {
  const owner = await account();
  const viewer = await account();
  const manager = await account();
  const outsider = await account();
  const { client, eventId } = owner;
  const viewerId = await invite(owner, viewer, "viewer");
  await invite(owner, manager, "guest_manager");
  assert.equal(
    checked(await client.rpc("subscription_status", { _event_id: eventId }), "new plan"),
    "trial_active",
  );
  await verify(client, eventId, [0, 0, 0, 0, 0]);

  // A second workspace has real, different gift and payment rows throughout the test.
  await plan(outsider, "premium_active");
  await gift(outsider, await guest(outsider), 111.19, "Bit", today);
  await payment(outsider, await expense(outsider), 91.99, yesterday);
  await verify(outsider.client, outsider.eventId, [11119, 11119, 0, 0, 0], [9199, 0]);
  await denied(client, outsider.eventId, "no access to a different owner's balance");

  const quick = await guest(owner);
  checked(
    await client.rpc("set_workspace_guest_reception", {
      _event_id: eventId,
      _guest_id: quick.id,
      _expected_updated_at: quick.updated_at,
      _gift_amount: 1.01,
      _payment_method: "מזומן",
    }),
    "undated quick gift",
  );
  const group = await guest(owner);
  const member = checked(
    await client
      .from("guest_members")
      .insert({
        guest_id: group.id,
        full_name: "QA member",
        position: 1,
      })
      .select("id")
      .single(),
    "personal gift recipient",
  );
  // Equal amounts must count twice. The guests.gift_amount projection must not be added again.
  await gift(owner, group, 2.02, "Bit", today, { member: member.id });
  await gift(owner, group, 2.02, "מזומן", today);
  await gift(owner, group, 3.03, "העברה", yesterday);
  await gift(owner, group, 0.01, "מזומן", null);
  const pending = await gift(owner, group, 4.04, "צ'ק", today, { due: yesterday });
  await gift(owner, group, 5.05, "צ'ק", tomorrow, { due: tomorrow });
  await gift(owner, group, 6.06, "צ'ק", null, { due: today, deposited: today });
  await gift(owner, group, 7.07, "צ'ק", today, { due: today, deposited: tomorrow });
  await gift(owner, group, 8.08, "צ'ק", yesterday, { due: tomorrow, deposited: today });
  const future = await gift(owner, group, 9.09, "PayBox", tomorrow);
  const original = [4748, 1415, 909, 2424, 102];
  await verify(client, eventId, original);
  await verify(viewer.client, eventId, original);
  await denied(manager.client, eventId, "guests_view alone is insufficient");
  await denied(anon, eventId, "anonymous access denied");
  await denied(outsider.client, eventId, "foreign access denied");

  await gift(owner, group, 4.14, "צ'ק", today, { due: yesterday, deposited: today }, pending);
  await verify(client, eventId, [4758, 1829, 505, 2424, 102]);
  assert.equal(
    checked(
      await client.rpc("delete_guest_gift", {
        _event_id: eventId,
        _gift_id: future.id,
        _expected_version: future.version,
      }),
      "remove future gift",
    ),
    true,
  );
  const edited = [3849, 1829, 505, 1515, 102];
  await verify(client, eventId, edited);

  await plan(owner, "premium_active");
  await verify(client, eventId, edited, [0, 0]);
  const cost = await expense(owner);
  await payment(owner, cost, 12.34, yesterday);
  const paid = await payment(owner, cost, 12.34, today);
  const upcoming = await payment(owner, await expense(owner), 0.09, tomorrow);
  await verify(client, eventId, edited, [2468, 9]);
  await verify(viewer.client, eventId, edited, [2468, 9]);
  await denied(manager.client, eventId, "Premium does not grant gifts_view");
  checked(
    await client
      .from("expense_payments")
      .update({ amount: 12.35, payment_date: tomorrow })
      .eq("id", paid)
      .select("id")
      .single(),
    "reschedule payment",
  );
  await verify(client, eventId, edited, [1234, 1244]);
  checked(
    await client.from("expense_payments").delete().eq("id", upcoming).select("id").single(),
    "remove payment",
  );
  await verify(client, eventId, edited, [1234, 1235]);

  await plan(owner, "premium_expired");
  await verify(client, eventId, edited, [1234, 1235]);
  await verify(viewer.client, eventId, edited, [1234, 1235]);
  await plan(owner, "trial_active");
  // Payment rows still exist. Mask both fields instead of reporting zero or revealing the totals.
  await verify(client, eventId, edited);
  await verify(viewer.client, eventId, edited);
  assert.equal(
    checked(await client.rpc("remove_event_member", { _member_id: viewerId }), "revoke viewer"),
    true,
  );
  await denied(viewer.client, eventId, "removed viewer loses access with the same session");
  await verify(outsider.client, outsider.eventId, [11119, 11119, 0, 0, 0], [9199, 0]);
} finally {
  // Remove invitees before the workspace owner, including after a failed assertion.
  const failed = [];
  for (const fixture of users.reverse()) {
    try {
      checked(await service.auth.admin.deleteUser(fixture.id), "delete temporary account");
    } catch {
      failed.push("user");
    }
  }
  assert.equal(failed.length, 0, "temporary account cleanup");
  const ids = users.map((user) => user.eventId).filter(Boolean);
  if (ids.length) {
    const remaining = checked(
      await service.from("events").select("id").in("id", ids),
      "verify event cleanup",
    );
    assert.equal(remaining.length, 0, "temporary event cleanup");
  }
}
console.log("PASS local gift balance, Israeli dates, payment visibility, roles and cleanup");
