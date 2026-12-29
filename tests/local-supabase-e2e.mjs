import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SB_QA_URL;
const anonKey = process.env.SB_QA_ANON_KEY;
const serviceKey = process.env.SB_QA_SERVICE_KEY;

if (!url || !anonKey || !serviceKey) {
  throw new Error("Local Supabase QA credentials are required");
}

const parsedUrl = new URL(url);
if (
  parsedUrl.protocol !== "http:" ||
  !["localhost", "127.0.0.1", "[::1]"].includes(parsedUrl.hostname)
) {
  throw new Error("QA is restricted to a loopback Supabase instance");
}

const clientOptions = {
  auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
};
const admin = createClient(url, serviceKey, clientOptions);
const createdUsers = [];

function expectSuccess(result, label) {
  assert.equal(result.error, null, `${label}: ${result.error?.message ?? "unknown error"}`);
  return result.data;
}

function expectBlocked(result, label) {
  assert.ok(result.error || result.data === null || result.data?.length === 0, label);
}

const planColumns =
  "id,event_id,plan,trial_started_at,trial_expires_at,premium_started_at,premium_expires_at";

async function checkPlanPrivacy(actor, eventId) {
  const read = (columns) => actor.from("subscriptions").select(columns).eq("event_id", eventId);
  const plan = expectSuccess(await read(planColumns).single(), "workspace subscription");
  assert.equal(plan.event_id, eventId);
  assert.equal(plan.plan, "trial");
  for (const field of ["price_paid", "payment_reference", "currency"]) {
    assert.equal((await read(field)).error?.code, "42501", "private billing column " + field);
  }
  const wildcard = await read("*");
  if (wildcard.error) assert.equal(wildcard.error.code, "42501");
  else assert.deepEqual(wildcard.data, [plan]);
}

async function checkGiftDeletion(owner, manager, memberId, legacyGroupId) {
  const eventId = owner.eventId;
  const [group] = expectSuccess(
    await owner.client.rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: "QA grouped gifts",
      _group_size: 2,
    }),
    "create guest for gift deletion",
  );
  const members = expectSuccess(
    await owner.client
      .from("guest_members")
      .insert(
        [1, 2].map((position) => ({
          guest_id: group.id,
          full_name: "QA member " + position,
          position,
        })),
      )
      .select("id,position"),
    "create members",
  );
  const linkedId = members.find((row) => row.position === 1).id;
  const [gift] = expectSuccess(
    await owner.client.rpc("save_guest_gift", {
      _event_id: eventId,
      _guest_id: group.id,
      _gift_id: null,
      _expected_version: null,
      _member_id: linkedId,
      _amount: 100,
      _payment_method: "Bit",
      _received_on: null,
      _check_due_on: null,
      _deposit_status: "not_applicable",
      _deposited_on: null,
      _notes: null,
    }),
    "create personal gift",
  );
  const readGift = async () =>
    expectSuccess(
      await owner.client.rpc("list_guest_gifts", { _event_id: eventId }),
      "read personal gift",
    ).find((item) => item.id === gift.id);
  const removeMember = (actor, id) =>
    actor.from("guest_members").delete().eq("id", id).select("id").single();
  const removeGroup = (actor, id) => actor.rpc("delete_workspace_guest", { _guest_id: id });
  const setRole = async (role) =>
    assert.equal(
      expectSuccess(
        await owner.client.rpc("update_event_member_role", {
          _member_id: memberId,
          _role: role,
        }),
        "assign " + role,
      ),
      true,
    );
  for (const role of ["event_manager", "guest_manager"]) {
    if (role === "guest_manager") await setRole(role);
    await checkPlanPrivacy(manager, eventId);
    for (const id of [group.id, legacyGroupId]) {
      assert.equal(
        (await removeGroup(manager, id)).error?.code,
        "42501",
        role + " cannot cascade gifts",
      );
    }
    const direct = await manager.from("guests").delete().eq("id", group.id);
    if (direct.error) assert.equal(direct.error.code, "42501");
    assert.equal((await removeMember(manager, linkedId)).error?.code, "42501");
    const preserved = await readGift();
    assert.equal(preserved?.member_id, linkedId);
    assert.equal(preserved?.version, gift.version);
    assert.equal(preserved?.amount, 100);
  }
  const plainId = members.find((row) => row.position === 2).id;
  assert.equal(
    expectSuccess(await removeMember(manager, plainId), "delete unlinked member").id,
    plainId,
  );
  await setRole("event_manager");
  assert.equal(
    expectSuccess(await removeMember(owner.client, linkedId), "owner detaches member").id,
    linkedId,
  );
  const detached = await readGift();
  assert.equal(detached?.member_id, null);
  assert.equal(detached?.amount, 100);
  assert.equal(detached?.version, gift.version + 1);
  assert.equal(
    expectSuccess(await removeGroup(owner.client, group.id), "owner deletes group"),
    true,
  );
  assert.equal(await readGift(), undefined);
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
  const client = createClient(url, anonKey, clientOptions);
  expectSuccess(await client.auth.signInWithPassword({ email, password }), `sign in ${label}`);
  const event = expectSuccess(
    await client.from("events").select("id").eq("owner_id", created.user.id).single(),
    `event ${label}`,
  );
  return { client, email, password, eventId: event.id, userId: created.user.id };
}

async function checkContactImport() {
  const owner = await makeUser("contacts");
  const peer = await makeUser("contacts-peer");
  const eventId = owner.eventId;
  const contact = (i) => ({
    _event_id: eventId,
    _request_id: randomUUID(),
    _full_name: "QA group " + i,
    _phone: "+97250" + (1000000 + i),
    _first_name: "דנה",
    _group_size: 2,
    _side: "כלה",
  });
  const save = (contacts, client = owner.client) =>
    client.rpc("import_workspace_contacts", { _event_id: eventId, _contacts: contacts });
  const guestRows = async () =>
    expectSuccess(
      await owner.client.rpc("list_workspace_guests", { _event_id: eventId }),
      "imported guests",
    );
  const greetings = async () =>
    expectSuccess(
      await owner.client.rpc("list_workspace_guest_recipient_names", { _event_id: eventId }),
      "imported greetings",
    );
  const [first, second] = [contact(1), contact(2)];
  assert.equal(
    (await save([first], createClient(url, anonKey, clientOptions))).error?.code,
    "42501",
  );
  assert.equal((await save([first], peer.client)).error?.code, "42501");
  assert.equal((await save([first, { ...second, _event_id: peer.eventId }])).error?.code, "22023");
  assert.equal((await save([first, { ...second, _first_name: "123" }])).error?.code, "22023");
  assert.equal((await save([first, first])).error?.code, "22023");
  assert.equal(
    (await save([first, { ...second, _group_category: "deleted category" }])).error?.code,
    "PT409",
  );
  assert.deepEqual(await guestRows(), []);
  assert.deepEqual(await greetings(), []);
  assert.deepEqual(
    expectSuccess(
      await admin.from("guest_import_requests").select("guest_id").eq("event_id", eventId),
      "no partial ledger",
    ),
    [],
  );

  const both = [first, { ...second, _first_name: null }];
  const [a, b] = await Promise.all([save(both), save(both)]);
  const results = [a, b].map((res) => expectSuccess(res, "concurrent import"));
  assert.deepEqual(results.map((rows) => rows[0].outcome).sort(), ["created", "replayed"]);
  assert.deepEqual(
    results[0].map((row) => row.imported_guest_id),
    results[1].map((row) => row.imported_guest_id),
  );
  assert.equal((await guestRows()).length, 2);
  const [identity] = await greetings();
  assert.equal(identity.phone_snapshot, first._phone);
  assert.equal(identity.first_name, first._first_name);
  assert.equal((await greetings()).length, 1);
  assert.equal((await save([{ ...first, _first_name: "עדן" }])).error?.code, "PT409");
  expectSuccess(
    await owner.client.rpc("save_workspace_recipient_names", {
      _event_id: eventId,
      _changes: [
        {
          guest_id: identity.guest_id,
          expected_phone: first._phone,
          expected_name: first._first_name,
          first_name: "מיה",
        },
      ],
    }),
    "edit after import",
  );
  assert.equal(expectSuccess(await save(both), "retry")[0].outcome, "replayed");
  assert.equal((await greetings())[0].first_name, "מיה");

  // A different actor and request key must not duplicate or overwrite a contact.
  const [inv] = expectSuccess(
    await owner.client.rpc("create_event_invitation", {
      _event_id: eventId,
      _email: peer.email,
      _role: "guest_manager",
    }),
    "contact manager",
  );
  expectSuccess(
    await peer.client.rpc("accept_event_invitation", { _token: inv.token }),
    "accept contact manager",
  );
  const duplicate = expectSuccess(await save([contact(1)], peer.client), "shared duplicate");
  assert.equal(duplicate[0].outcome, "duplicate");
  assert.equal(duplicate[0].imported_guest_id, null);
  const [own, other] = await Promise.all([save([contact(3)]), save([contact(3)], peer.client)]);
  assert.deepEqual(
    [own, other].map((r) => expectSuccess(r, "concurrent editors")[0].outcome).sort(),
    ["created", "duplicate"],
  );
  const legacy = { ...contact(4) };
  delete legacy._first_name;
  const [prior] = expectSuccess(
    await owner.client.rpc("create_workspace_guest_from_contact", legacy),
    "old single import",
  );
  const [restored] = expectSuccess(
    await save([{ ...legacy, _first_name: "מיכל" }]),
    "old draft retry",
  );
  assert.equal(restored.outcome, "replayed");
  assert.equal(restored.imported_guest_id, prior.id);
  assert.ok(!(await greetings()).some((row) => row.guest_id === prior.id));
  assert.equal(
    (
      await owner.client.rpc("create_workspace_guest_from_contact", {
        ...legacy,
        _request_id: randomUUID(),
        _phone: first._phone,
      })
    ).error?.message,
    "IMPORT_PHONE_EXISTS",
  );
  for (const [i, formatted] of [
    [5, "050-100-0005"],
    [6, "00972 (50) 1000006"],
    [7, "972501000007"],
  ]) {
    expectSuccess(
      await owner.client.rpc("create_workspace_guest", {
        _event_id: eventId,
        _full_name: "Manual",
        _phone: formatted,
      }),
      "manual contact",
    );
    assert.equal(
      expectSuccess(await save([contact(i)]), "normalized duplicate")[0].outcome,
      "duplicate",
    );
  }

  assert.equal(
    expectSuccess(
      await owner.client.rpc("delete_workspace_guest", { _guest_id: identity.guest_id }),
      "remove contact",
    ),
    true,
  );
  assert.equal(expectSuccess(await save([first]), "deleted replay")[0].outcome, "unavailable");
  assert.equal((await guestRows()).length, 6);
  const fullBatch = Array.from({ length: 100 }, (_, i) => contact(i + 100));
  const many = expectSuccess(await save(fullBatch), "100 contacts");
  assert.equal(many.length, 100);
  assert.ok(many.every((r, i) => r.input_index === i && r.outcome === "created"));
  assert.equal((await greetings()).length, 101);
  expectSuccess(
    await admin
      .from("subscriptions")
      .update({ trial_expires_at: new Date(Date.now() - 86400000).toISOString() })
      .eq("event_id", eventId),
    "expire trial",
  );
  assert.equal((await save([contact(888)])).error?.code, "42501");
  assert.equal((await save([second])).error?.code, "42501");
  console.log(
    "PASS contact identity replay, batch rollback, mixed clients, roles, collision, 100 rows and expiry",
  );
}

try {
  await checkContactImport();
  const owner = await makeUser("owner");
  const stranger = await makeUser("stranger");
  const ownerRoles = expectSuccess(
    await owner.client.from("user_roles").select("role").eq("user_id", owner.userId),
    "new user roles",
  );
  assert.deepEqual(
    ownerRoles.map((row) => row.role),
    ["user"],
    "new users have no admin exception",
  );

  const category = expectSuccess(
    await owner.client
      .from("guest_categories")
      .insert({ event_id: owner.eventId, name: "QA חברים", color: "#2563eb", sort_order: 0 })
      .select("id,name,color,sort_order")
      .single(),
    "owner creates guest category",
  );
  assert.equal(category.name, "QA חברים");
  const secondCategory = expectSuccess(
    await owner.client
      .from("guest_categories")
      .insert({ event_id: owner.eventId, name: "QA עבודה", color: "#059669", sort_order: 1 })
      .select("id")
      .single(),
    "owner creates second guest category",
  );
  expectBlocked(
    await stranger.client.from("guest_categories").select("id").eq("event_id", owner.eventId),
    "stranger cannot read guest categories",
  );
  expectBlocked(
    await owner.client
      .from("guest_categories")
      .update({ name: "direct rename" })
      .eq("id", category.id),
    "category name requires atomic RPC",
  );

  const guest = expectSuccess(
    await owner.client.rpc("create_workspace_guest", {
      _event_id: owner.eventId,
      _full_name: "QA Guest",
      _group_size: 2,
      _group_category: "QA חברים",
    }),
    "trial guest create",
  );
  const guestId = guest[0].id;
  const renamedCategory = expectSuccess(
    await owner.client.rpc("rename_guest_category", {
      _category_id: category.id,
      _name: "QA משפחה",
    }),
    "owner renames category",
  );
  assert.equal(renamedCategory[0].name, "QA משפחה");
  assert.equal(
    expectSuccess(
      await owner.client.rpc("reorder_guest_categories", {
        _event_id: owner.eventId,
        _ordered_ids: [secondCategory.id, category.id],
      }),
      "owner reorders categories",
    ),
    2,
  );
  const orderedCategories = expectSuccess(
    await owner.client
      .from("guest_categories")
      .select("id,sort_order")
      .eq("event_id", owner.eventId)
      .order("sort_order"),
    "category order after reorder",
  );
  assert.deepEqual(
    orderedCategories.map((row) => row.id),
    [secondCategory.id, category.id],
  );
  expectBlocked(
    await owner.client.rpc("reorder_guest_categories", {
      _event_id: owner.eventId,
      _ordered_ids: [category.id, category.id],
    }),
    "duplicate category order rejected",
  );
  const guestAfterRename = expectSuccess(
    await owner.client.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "guest label after category rename",
  );
  assert.equal(guestAfterRename.find((row) => row.id === guestId)?.group_category, "QA משפחה");
  expectBlocked(
    await stranger.client.rpc("delete_guest_category", { _category_id: category.id }),
    "stranger cannot delete category",
  );
  assert.equal(
    expectSuccess(
      await owner.client.rpc("delete_guest_category", { _category_id: category.id }),
      "owner deletes category",
    ),
    1,
  );
  const guestAfterDelete = expectSuccess(
    await owner.client.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "guest label after category deletion",
  );
  assert.equal(guestAfterDelete.find((row) => row.id === guestId)?.group_category, null);

  for (let i = 0; i < 2; i += 1) {
    expectSuccess(
      await owner.client
        .from("guest_members")
        .insert({ guest_id: guestId, full_name: `QA member ${i}` })
        .select("id")
        .single(),
      `trial guest member ${i + 1}`,
    );
  }
  expectBlocked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: guestId, full_name: "QA excess member" })
      .select("id")
      .single(),
    "guest member count cannot exceed group size",
  );

  const issuedLink = expectSuccess(
    await owner.client.rpc("issue_guest_rsvp_link", { _guest_id: guestId }),
    "issue trial RSVP link",
  );
  assert.equal(issuedLink.length, 1);
  const publicClient = createClient(url, anonKey, clientOptions);
  const billing = { price_paid: 132, payment_reference: "synthetic-local-reference" };
  assert.deepEqual(
    expectSuccess(
      await admin
        .from("subscriptions")
        .update(billing)
        .eq("event_id", owner.eventId)
        .select("price_paid,payment_reference")
        .single(),
      "service billing access",
    ),
    billing,
  );
  await checkPlanPrivacy(owner.client, owner.eventId);
  assert.deepEqual(
    expectSuccess(
      await stranger.client.from("subscriptions").select(planColumns).eq("event_id", owner.eventId),
      "cross-event plan read",
    ),
    [],
  );
  assert.equal((await publicClient.from("subscriptions").select("plan")).error?.code, "42501");
  expectBlocked(
    await publicClient.from("guest_rsvp_links").select("id"),
    "anonymous direct RSVP link table access blocked",
  );
  const publicView = expectSuccess(
    await publicClient.rpc("get_public_rsvp", { _token: issuedLink[0].token }),
    "anonymous RSVP view",
  );
  assert.equal(publicView[0].group_size, 2);
  expectBlocked(
    await publicClient.rpc("submit_public_rsvp", {
      _token: issuedLink[0].token,
      _confirmed_count: 3,
    }),
    "RSVP cannot exceed group size",
  );
  const submitted = expectSuccess(
    await publicClient.rpc("submit_public_rsvp", {
      _token: issuedLink[0].token,
      _confirmed_count: 1,
    }),
    "anonymous RSVP submit",
  );
  assert.equal(submitted[0].confirmed_count, 1);
  assert.equal(submitted[0].status, "partially_confirmed");
  const publicAfterSubmit = expectSuccess(
    await publicClient.rpc("get_public_rsvp", { _token: issuedLink[0].token }),
    "anonymous RSVP after submit",
  );
  assert.equal(publicAfterSubmit[0].status, "partially_confirmed");
  assert.equal(publicAfterSubmit[0].confirmed_count, 1);
  const ownerRsvp = expectSuccess(
    await owner.client.rpc("list_workspace_rsvps", { _event_id: owner.eventId }),
    "owner views workspace RSVP",
  ).find((row) => row.guest_id === guestId);
  assert.equal(ownerRsvp?.status, "partially_confirmed");
  assert.equal(ownerRsvp?.confirmed_count, 1);
  expectBlocked(
    await stranger.client.rpc("list_workspace_rsvps", { _event_id: owner.eventId }),
    "nonmember cannot view workspace RSVP",
  );
  expectBlocked(
    await stranger.client.rpc("set_guest_rsvp_state", {
      _guest_id: guestId,
      _status: "confirmed",
      _confirmed_count: 2,
    }),
    "nonmember cannot edit workspace RSVP",
  );
  const invalidView = expectSuccess(
    await publicClient.rpc("get_public_rsvp", { _token: "invalid-token" }),
    "invalid RSVP token",
  );
  assert.equal(invalidView.length, 0, "invalid token exposes no guest data");

  const strangerGuests = await stranger.client.rpc("list_workspace_guests", {
    _event_id: owner.eventId,
  });
  assert.ok(
    strangerGuests.error || strangerGuests.data?.length === 0,
    "cross-tenant guest read blocked",
  );
  expectBlocked(
    await stranger.client.from("guest_members").select("id").eq("guest_id", guestId),
    "cross-tenant member read blocked",
  );

  expectSuccess(
    await owner.client.rpc("update_workspace_guest_gift", {
      _guest_id: guestId,
      _gift_amount: 150,
      _payment_method: "מזומן",
    }),
    "trial gift edit",
  );
  expectBlocked(
    await stranger.client.rpc("update_workspace_guest_gift", {
      _guest_id: guestId,
      _gift_amount: 999,
      _payment_method: "מזומן",
    }),
    "nonmember cannot edit gift",
  );
  expectBlocked(
    await owner.client.rpc("update_workspace_guest_attendance", {
      _guest_id: guestId,
      _arrived: true,
      _arrived_count: 1,
    }),
    "trial attendance blocked",
  );

  const currentGuest = async () =>
    expectSuccess(
      await owner.client.rpc("list_workspace_guests", { _event_id: owner.eventId }),
      "current reception row",
    ).find((row) => row.id === guestId);
  const reception = (client, version, change) =>
    client.rpc("set_workspace_guest_reception", {
      _event_id: owner.eventId,
      _guest_id: guestId,
      _expected_updated_at: version,
      ...change,
    });
  const trialGuest = await currentGuest();
  const trialVersion = trialGuest.updated_at;
  const giftPatch = { _gift_amount: 150, _payment_method: "מזומן" };
  const arrival = { _arrived_count: 1 };
  const anonymous = createClient(url, anonKey, clientOptions);
  for (const actor of [anonymous, stranger.client]) {
    assert.equal((await reception(actor, trialVersion, giftPatch)).error?.code, "42501");
  }
  assert.equal((await reception(owner.client, trialVersion, arrival)).error?.code, "42501");
  assert.equal(
    (await reception(owner.client, trialVersion, { ...giftPatch, ...arrival })).error?.code,
    "22023",
  );
  assert.equal((await reception(owner.client, null, giftPatch)).error?.code, "PT409");
  const [trialGift] = expectSuccess(
    await reception(owner.client, trialVersion, giftPatch),
    "Trial allows protected gift",
  );
  assert.equal(trialGift.gift_amount, 150);
  assert.notEqual(trialGift.updated_at, trialVersion);
  const staleGift = await reception(owner.client, trialVersion, { _gift_amount: 990 });
  assert.equal(staleGift.status, 409);
  assert.equal(staleGift.error?.message, "GUEST_RECEPTION_CONFLICT");
  assert.equal((await currentGuest()).gift_amount, 150);

  const expenseIds = [];
  for (let i = 0; i < 5; i += 1) {
    const row = expectSuccess(
      await owner.client
        .from("expenses")
        .insert({ event_id: owner.eventId, name: `QA expense ${i}`, category: "QA", price: 10 })
        .select("id")
        .single(),
      `trial expense ${i + 1}`,
    );
    expenseIds.push(row.id);
  }
  expectBlocked(
    await owner.client
      .from("expenses")
      .insert({ event_id: owner.eventId, name: "QA sixth", category: "QA", price: 10 })
      .select("id")
      .single(),
    "sixth trial expense blocked",
  );
  expectBlocked(
    await owner.client
      .from("expenses")
      .update({ requires_deposit: true })
      .eq("id", expenseIds[0])
      .select("id"),
    "trial deposit update blocked",
  );
  expectBlocked(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id: expenseIds[0], amount: 5 })
      .select("id")
      .single(),
    "trial payment blocked",
  );
  expectBlocked(
    await stranger.client
      .from("expenses")
      .update({ name: "cross tenant" })
      .eq("id", expenseIds[0])
      .select("id"),
    "cross-tenant expense update blocked",
  );

  const eventPlan = expectSuccess(
    await owner.client
      .from("event_budget_plans")
      .insert({ event_id: owner.eventId, amount: 0 })
      .select("event_id,amount,version")
      .single(),
    "owner saves explicit zero event target",
  );
  assert.equal(Number(eventPlan.amount), 0);
  assert.equal(eventPlan.version, 1);
  const expensePlan = expectSuccess(
    await owner.client
      .from("expense_budget_targets")
      .insert({ expense_id: expenseIds[0], amount: 250.5 })
      .select("expense_id,amount,version")
      .single(),
    "owner saves expense target",
  );
  assert.equal(Number(expensePlan.amount), 250.5);
  const joinedExpensePlans = await owner.client
    .from("expense_budget_targets")
    .select("expense_id,amount,version,expenses!inner(event_id)", { count: "exact" })
    .eq("expenses.event_id", owner.eventId)
    .order("expense_id")
    .range(0, 499);
  expectSuccess(joinedExpensePlans, "owner loads joined expense targets");
  assert.equal(joinedExpensePlans.count, 1);
  assert.equal(joinedExpensePlans.data[0].expenses.event_id, owner.eventId);
  const updatedPlan = expectSuccess(
    await owner.client
      .from("event_budget_plans")
      .update({ amount: 1000 })
      .eq("event_id", owner.eventId)
      .eq("version", 1)
      .select("amount,version")
      .single(),
    "owner updates event target with version",
  );
  assert.equal(updatedPlan.version, 2);
  assert.equal(
    expectSuccess(
      await owner.client
        .from("event_budget_plans")
        .update({ amount: 2000 })
        .eq("event_id", owner.eventId)
        .eq("version", 1)
        .select("event_id"),
      "stale target update returns no rows",
    ).length,
    0,
  );
  expectBlocked(
    await owner.client
      .from("expense_budget_targets")
      .update({ amount: 1.001 })
      .eq("expense_id", expenseIds[0])
      .select("expense_id"),
    "fractional agora target blocked",
  );
  assert.equal(
    expectSuccess(
      await stranger.client.from("event_budget_plans").select("event_id"),
      "outsider event targets",
    ).length,
    0,
  );
  assert.equal(
    expectSuccess(
      await stranger.client.from("expense_budget_targets").select("expense_id"),
      "outsider expense targets",
    ).length,
    0,
  );

  const vendor = expectSuccess(
    await owner.client
      .from("vendors")
      .insert({ event_id: owner.eventId, business_name: "QA Venue", category: "venue" })
      .select("id,event_id,business_name,is_required")
      .single(),
    "owner creates vendor",
  );
  assert.equal(vendor.event_id, owner.eventId);
  assert.equal(vendor.is_required, false);
  const vendorId = vendor.id;
  assert.equal(
    expectSuccess(
      await owner.client
        .from("vendors")
        .update({ business_name: "QA Venue Updated", is_required: true })
        .eq("id", vendorId)
        .select("business_name")
        .single(),
      "owner updates vendor",
    ).business_name,
    "QA Venue Updated",
  );
  expectBlocked(
    await stranger.client.from("vendors").select("id,is_required").eq("id", vendorId),
    "nonmember cannot read vendor",
  );
  expectBlocked(
    await stranger.client
      .from("vendors")
      .update({ is_required: false })
      .eq("id", vendorId)
      .select("id"),
    "nonmember cannot update vendor",
  );
  expectBlocked(
    await owner.client
      .from("vendors")
      .update({ event_id: stranger.eventId })
      .eq("id", vendorId)
      .select("id"),
    "vendor event cannot be reassigned",
  );
  expectBlocked(
    await owner.client.from("vendor_events").select("id"),
    "vendor audit is not directly readable",
  );

  expectBlocked(
    await stranger.client.rpc("create_event_invitation", {
      _event_id: owner.eventId,
      _email: stranger.email,
      _role: "viewer",
    }),
    "nonowner cannot invite to another workspace",
  );
  const invitation = expectSuccess(
    await owner.client.rpc("create_event_invitation", {
      _event_id: owner.eventId,
      _email: stranger.email,
      _role: "viewer",
    }),
    "owner creates viewer invitation",
  );
  assert.equal(invitation.length, 1);
  assert.ok(invitation[0].token, "invitation returns a one-time token");
  const reissued = expectSuccess(
    await owner.client.rpc("reissue_event_invitation", {
      _invitation_id: invitation[0].invitation_id,
    }),
    "owner reissues invitation",
  );
  assert.equal(reissued.length, 1);
  assert.notEqual(reissued[0].token, invitation[0].token);
  expectBlocked(
    await stranger.client.rpc("accept_event_invitation", { _token: invitation[0].token }),
    "old invitation token is invalid after reissue",
  );
  expectBlocked(
    await owner.client.rpc("accept_event_invitation", { _token: reissued[0].token }),
    "invitation cannot be accepted by a different email",
  );
  const accepted = expectSuccess(
    await stranger.client.rpc("accept_event_invitation", { _token: reissued[0].token }),
    "invitee accepts workspace invitation",
  );
  assert.equal(accepted[0].event_id, owner.eventId);
  assert.equal(accepted[0].role, "viewer");
  expectBlocked(
    await stranger.client.rpc("accept_event_invitation", { _token: reissued[0].token }),
    "accepted invitation cannot be replayed",
  );
  const workspaceAccess = expectSuccess(
    await stranger.client.rpc("list_my_workspace_access"),
    "collaborator workspace access",
  ).find((row) => row.event_id === owner.eventId);
  assert.equal(workspaceAccess?.workspace_role, "viewer");
  assert.ok(workspaceAccess.effective_capabilities.includes("vendors_view"));
  assert.ok(!workspaceAccess.effective_capabilities.includes("vendors_edit"));
  assert.ok(workspaceAccess.effective_capabilities.includes("gifts_view"));
  assert.ok(!workspaceAccess.effective_capabilities.includes("gifts_edit"));
  assert.ok(workspaceAccess.effective_capabilities.includes("rsvp_view"));
  assert.ok(!workspaceAccess.effective_capabilities.includes("rsvp_edit"));
  assert.equal(
    expectSuccess(
      await stranger.client
        .from("event_budget_plans")
        .select("amount")
        .eq("event_id", owner.eventId),
      "viewer reads event target",
    ).length,
    1,
  );
  assert.equal(
    expectSuccess(
      await stranger.client
        .from("expense_budget_targets")
        .select("amount")
        .eq("expense_id", expenseIds[0]),
      "viewer reads expense target",
    ).length,
    1,
  );
  const viewerJoinedPlans = await stranger.client
    .from("expense_budget_targets")
    .select("expense_id,amount,version,expenses!inner(event_id)", { count: "exact" })
    .eq("expenses.event_id", owner.eventId)
    .order("expense_id")
    .range(0, 499);
  expectSuccess(viewerJoinedPlans, "viewer loads joined expense targets");
  assert.equal(viewerJoinedPlans.count, 1);
  expectBlocked(
    await stranger.client
      .from("event_budget_plans")
      .update({ amount: 3000 })
      .eq("event_id", owner.eventId)
      .select("event_id"),
    "viewer cannot change event target",
  );
  const viewerGuest = expectSuccess(
    await stranger.client.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "viewer reads gift through masked guest RPC",
  ).find((row) => row.id === guestId);
  assert.equal(viewerGuest?.can_view_gifts, true);
  assert.equal(Number(viewerGuest?.gift_amount), 150);
  assert.equal(viewerGuest?.payment_method, "מזומן");
  expectBlocked(
    await stranger.client.rpc("update_workspace_guest_gift", {
      _guest_id: guestId,
      _gift_amount: 999,
      _payment_method: "מזומן",
    }),
    "viewer cannot edit gift",
  );
  const viewerRsvp = expectSuccess(
    await stranger.client.rpc("list_workspace_rsvps", { _event_id: owner.eventId }),
    "viewer reads workspace RSVP",
  ).find((row) => row.guest_id === guestId);
  assert.equal(viewerRsvp?.status, "partially_confirmed");
  expectBlocked(
    await stranger.client.rpc("set_guest_rsvp_state", {
      _guest_id: guestId,
      _status: "confirmed",
      _confirmed_count: 2,
    }),
    "viewer cannot edit RSVP",
  );
  expectBlocked(
    await stranger.client.rpc("mark_guest_rsvp_contact", {
      _guest_id: guestId,
      _contact_type: "reminder",
    }),
    "viewer cannot mark RSVP reminder",
  );
  expectBlocked(
    await stranger.client.rpc("set_workspace_rsvp_settings", {
      _event_id: owner.eventId,
      _rsvp_collect_dietary: true,
    }),
    "viewer cannot change RSVP settings",
  );
  assert.equal(
    expectSuccess(
      await stranger.client.from("vendors").select("is_required").eq("id", vendorId).single(),
      "viewer vendor read",
    ).is_required,
    true,
  );
  expectBlocked(
    await stranger.client
      .from("vendors")
      .insert({ event_id: owner.eventId, business_name: "QA forbidden", category: "venue" })
      .select("id")
      .single(),
    "viewer cannot create vendor",
  );
  expectBlocked(
    await stranger.client
      .from("vendors")
      .update({ is_required: false })
      .eq("id", vendorId)
      .select("id"),
    "viewer cannot update vendor",
  );
  expectBlocked(
    await stranger.client.from("vendors").delete().eq("id", vendorId).select("id"),
    "viewer cannot delete vendor",
  );

  const memberId = expectSuccess(
    await owner.client.rpc("list_workspace_members", { _event_id: owner.eventId }),
    "owner lists workspace members",
  ).find((row) => row.user_id === stranger.userId)?.member_id;
  assert.ok(memberId, "accepted collaborator appears in member list");
  assert.equal(
    expectSuccess(
      await owner.client.rpc("update_event_member_role", {
        _member_id: memberId,
        _role: "event_manager",
      }),
      "owner promotes collaborator to event manager",
    ),
    true,
  );
  const managerAccess = expectSuccess(
    await stranger.client.rpc("list_my_workspace_access"),
    "event manager workspace access",
  ).find((row) => row.event_id === owner.eventId);
  assert.ok(managerAccess.effective_capabilities.includes("vendors_edit"));
  assert.ok(!managerAccess.effective_capabilities.includes("expenses_edit"));
  assert.ok(managerAccess.effective_capabilities.includes("rsvp_edit"));
  assert.ok(!managerAccess.effective_capabilities.includes("gifts_view"));
  assert.ok(!managerAccess.effective_capabilities.includes("gifts_edit"));
  assert.equal(
    expectSuccess(
      await stranger.client
        .from("event_budget_plans")
        .select("event_id")
        .eq("event_id", owner.eventId),
      "event manager cannot read event target",
    ).length,
    0,
  );
  assert.equal(
    expectSuccess(
      await stranger.client
        .from("expense_budget_targets")
        .select("expense_id")
        .eq("expense_id", expenseIds[0]),
      "event manager cannot read expense target",
    ).length,
    0,
  );
  const managerGuest = expectSuccess(
    await stranger.client.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "event manager guest RPC masks gifts",
  ).find((row) => row.id === guestId);
  assert.equal(managerGuest?.can_view_gifts, false);
  assert.equal(managerGuest?.gift_amount, null);
  assert.equal(managerGuest?.payment_method, null);
  expectBlocked(
    await stranger.client.from("guests").select("gift_amount,payment_method").eq("id", guestId),
    "event manager cannot bypass gift mask through direct table read",
  );
  expectBlocked(
    await stranger.client.rpc("update_workspace_guest_gift", {
      _guest_id: guestId,
      _gift_amount: 999,
      _payment_method: "מזומן",
    }),
    "event manager cannot edit gift",
  );
  assert.equal(
    (await reception(stranger.client, managerGuest.updated_at, giftPatch)).error?.code,
    "42501",
  );
  await checkGiftDeletion(owner, stranger.client, memberId, guestId);
  expectBlocked(
    await stranger.client.from("subscription_events").select("id").eq("event_id", owner.eventId),
    "billing audit hidden",
  );
  const managerRsvp = expectSuccess(
    await stranger.client.rpc("set_guest_rsvp_state", {
      _guest_id: guestId,
      _status: "confirmed",
      _confirmed_count: 2,
    }),
    "event manager manually confirms RSVP",
  );
  assert.equal(managerRsvp[0].status, "confirmed");
  assert.equal(managerRsvp[0].confirmed_count, 2);
  const managerReminder = expectSuccess(
    await stranger.client.rpc("mark_guest_rsvp_contact", {
      _guest_id: guestId,
      _contact_type: "reminder",
    }),
    "event manager marks RSVP reminder",
  );
  assert.ok(managerReminder[0].last_reminder_at);
  assert.equal(
    expectSuccess(
      await stranger.client.rpc("set_workspace_rsvp_settings", {
        _event_id: owner.eventId,
        _rsvp_collect_dietary: true,
      }),
      "event manager changes RSVP settings",
    )[0].rsvp_collect_dietary,
    true,
  );
  assert.equal(
    expectSuccess(
      await publicClient.rpc("get_public_rsvp", { _token: issuedLink[0].token }),
      "public RSVP reflects manual status",
    )[0].status,
    "confirmed",
  );
  expectSuccess(
    await stranger.client
      .from("vendors")
      .update({ is_required: false })
      .eq("id", vendorId)
      .select("id")
      .single(),
    "event manager updates vendor",
  );
  const audit = expectSuccess(
    await admin
      .from("vendor_events")
      .select("details")
      .eq("vendor_id", vendorId)
      .eq("action", "vendor_updated"),
    "local vendor audit",
  );
  assert.equal(audit.length, 2);
  assert.ok(audit.some(({ details }) => details.is_required === true));
  assert.deepEqual(audit.find(({ details }) => details.is_required === false)?.details, {
    changed_fields: ["is_required"],
    is_required: false,
  });
  expectBlocked(
    await stranger.client
      .from("expenses")
      .update({ vendor_id: vendorId })
      .eq("id", expenseIds[0])
      .select("id"),
    "vendor manager cannot link expense without expenses edit",
  );
  assert.equal(
    expectSuccess(
      await owner.client
        .from("expenses")
        .update({ vendor_id: vendorId })
        .eq("id", expenseIds[0])
        .select("vendor_id")
        .single(),
      "owner links vendor to expense",
    ).vendor_id,
    vendorId,
  );
  expectSuccess(
    await owner.client.from("vendors").delete().eq("id", vendorId).select("id").single(),
    "owner deletes linked vendor",
  );
  assert.equal(
    expectSuccess(
      await owner.client.from("expenses").select("vendor_id").eq("id", expenseIds[0]).single(),
      "deleted vendor unlinks expense",
    ).vendor_id,
    null,
  );
  const remainingVendor = expectSuccess(
    await owner.client
      .from("vendors")
      .insert({ event_id: owner.eventId, business_name: "QA Required", category: "venue" })
      .select("id")
      .single(),
    "prepare remaining vendor",
  );
  assert.equal(
    expectSuccess(
      await owner.client.rpc("remove_event_member", { _member_id: memberId }),
      "owner removes collaborator",
    ),
    true,
  );
  expectBlocked(
    await stranger.client.from("vendors").select("id").eq("event_id", owner.eventId),
    "removed collaborator loses vendor read",
  );
  assert.ok(
    !expectSuccess(
      await stranger.client.rpc("list_my_workspace_access"),
      "workspace after removal",
    ).some((row) => row.event_id === owner.eventId),
    "removed collaborator loses workspace entry",
  );
  const revokedInvitation = expectSuccess(
    await owner.client.rpc("create_event_invitation", {
      _event_id: owner.eventId,
      _email: stranger.email,
      _role: "viewer",
    }),
    "owner creates revocable invitation",
  )[0];
  assert.equal(
    expectSuccess(
      await owner.client.rpc("revoke_event_invitation", {
        _invitation_id: revokedInvitation.invitation_id,
      }),
      "owner revokes invitation",
    ),
    true,
  );
  expectBlocked(
    await stranger.client.rpc("accept_event_invitation", { _token: revokedInvitation.token }),
    "revoked invitation cannot be accepted",
  );

  expectBlocked(
    await owner.client.rpc("admin_set_subscription", {
      _event_id: owner.eventId,
      _action: "grant_premium",
      _months: 1,
    }),
    "ordinary user cannot grant premium",
  );
  expectSuccess(
    await admin.from("user_roles").insert({ user_id: stranger.userId, role: "admin" }),
    "local QA admin role",
  );
  const granted = expectSuccess(
    await stranger.client.rpc("admin_set_subscription", {
      _event_id: owner.eventId,
      _action: "grant_premium",
      _months: 1,
    }),
    "admin grants premium",
  );
  assert.equal(granted.plan, "premium");
  const adminRow = expectSuccess(
    await stranger.client
      .from("events")
      .select(`id,owner_id,event_name,wedding_date,subscriptions(${planColumns})`)
      .eq("id", owner.eventId)
      .single(),
    "admin sees nested event plan",
  );
  assert.equal([adminRow.subscriptions].flat()[0].plan, "premium");
  expectSuccess(
    await owner.client
      .from("expenses")
      .insert({ event_id: owner.eventId, name: "QA premium sixth", category: "QA", price: 10 })
      .select("id")
      .single(),
    "premium sixth expense",
  );
  expectSuccess(
    await owner.client
      .from("expenses")
      .update({ requires_deposit: true })
      .eq("id", expenseIds[0])
      .select("id")
      .single(),
    "premium deposit update",
  );
  const premiumPayment = expectSuccess(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id: expenseIds[0], amount: 5 })
      .select("id")
      .single(),
    "premium payment",
  );
  const paymentQueryOutsider = await makeUser("payment-query-outsider");
  const ownerExpenseSource = await owner.client
    .from("expenses")
    .select("id,name,price,meal_price,requires_deposit,deposit_percent,deposit_date,balance_date", {
      count: "exact",
    })
    .eq("event_id", owner.eventId)
    .order("id")
    .range(0, 499);
  expectSuccess(ownerExpenseSource, "notification expense source for owner");
  assert.equal(ownerExpenseSource.count, 6);
  assert.ok(ownerExpenseSource.data.some((row) => row.id === expenseIds[0]));
  const ownerPaymentSource = await owner.client
    .from("expense_payments")
    .select(
      "id,expense_id,amount,payment_date,payment_type,payment_method,note,expenses!inner(event_id)",
      { count: "exact" },
    )
    .eq("expenses.event_id", owner.eventId)
    .order("id")
    .range(0, 499);
  expectSuccess(ownerPaymentSource, "notification payment source for owner");
  assert.equal(ownerPaymentSource.count, 1);
  assert.equal(ownerPaymentSource.data[0].id, premiumPayment.id);
  assert.equal(ownerPaymentSource.data[0].expense_id, expenseIds[0]);
  assert.equal(ownerPaymentSource.data[0].expenses.event_id, owner.eventId);
  expectBlocked(
    await paymentQueryOutsider.client
      .from("expenses")
      .select(
        "id,name,price,meal_price,requires_deposit,deposit_percent,deposit_date,balance_date",
        { count: "exact" },
      )
      .eq("event_id", owner.eventId)
      .order("id")
      .range(0, 499),
    "ordinary nonmember cannot read notification expense source",
  );
  expectBlocked(
    await paymentQueryOutsider.client
      .from("expense_payments")
      .select(
        "id,expense_id,amount,payment_date,payment_type,payment_method,note,expenses!inner(event_id)",
        { count: "exact" },
      )
      .eq("expenses.event_id", owner.eventId)
      .order("id")
      .range(0, 499),
    "ordinary nonmember cannot read notification payment source",
  );
  const secondOperator = createClient(url, anonKey, clientOptions);
  expectSuccess(
    await secondOperator.auth.signInWithPassword({ email: owner.email, password: owner.password }),
    "second reception operator signs in independently",
  );
  const beforeOtherOperatorUpdate = expectSuccess(
    await secondOperator.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "second operator reads reception list before update",
  ).find((row) => row.id === guestId);
  assert.ok(beforeOtherOperatorUpdate);
  assert.notEqual(beforeOtherOperatorUpdate.arrived, true);
  expectSuccess(
    await owner.client.rpc("update_workspace_guest_attendance", {
      _guest_id: guestId,
      _arrived: true,
      _arrived_count: 1,
    }),
    "premium attendance",
  );
  const afterOtherOperatorRefresh = expectSuccess(
    await secondOperator.rpc("list_workspace_guests", { _event_id: owner.eventId }),
    "second operator refreshes reception list after update",
  ).find((row) => row.id === guestId);
  assert.equal(afterOtherOperatorRefresh?.arrived, true);
  assert.equal(afterOtherOperatorRefresh?.arrived_count, 1);

  assert.equal(
    (await reception(secondOperator, beforeOtherOperatorUpdate.updated_at, { _arrived_count: 0 }))
      .error?.code,
    "PT409",
    "legacy write changes the guest revision",
  );
  const original = afterOtherOperatorRefresh.updated_at;
  for (const count of [-1, 3]) {
    assert.equal(
      (await reception(owner.client, original, { _arrived_count: count })).error?.code,
      "22023",
    );
  }
  const simultaneous = await Promise.all([
    reception(owner.client, original, { _arrived_count: 0 }),
    reception(secondOperator, original, { _arrived_count: 2 }),
  ]);
  const winner = simultaneous.find((result) => !result.error);
  const loser = simultaneous.find((result) => result.error);
  assert.equal(loser?.error.code, "PT409", "one conflicting operation");
  assert.equal(winner?.data?.length, 1, "one successful write");
  const saved = await currentGuest();
  assert.equal(saved.arrived_count, winner.data[0].arrived_count);
  assert.equal(saved.arrived, saved.arrived_count > 0);
  assert.equal(saved.updated_at, winner.data[0].updated_at);
  assert.equal(saved.gift_amount, 150);
  const [corrected] = expectSuccess(
    await reception(secondOperator, saved.updated_at, arrival),
    "explicit retry with latest version",
  );
  assert.equal(corrected.arrived_count, 1);

  // Editing only check metadata in the detailed ledger can leave guests.updated_at unchanged.
  const [check] = expectSuccess(
    await reception(owner.client, corrected.updated_at, {
      _gift_amount: 150,
      _payment_method: "צ'ק",
    }),
    "quick check entry",
  );
  const readCheck = async () =>
    expectSuccess(
      await owner.client.rpc("list_guest_gifts", { _event_id: owner.eventId }),
      "read check ledger",
    ).find((entry) => entry.guest_id === guestId && entry.legacy_slot);
  const legacy = await readCheck();
  expectSuccess(
    await owner.client.rpc("save_guest_gift", {
      _event_id: owner.eventId,
      _guest_id: guestId,
      _gift_id: legacy.id,
      _expected_version: legacy.version,
      _member_id: null,
      _amount: 150,
      _payment_method: "צ'ק",
      _received_on: null,
      _check_due_on: "2026-01-10",
      _deposit_status: "deposited",
      _deposited_on: "2026-01-12",
      _notes: "QA",
    }),
    "record deposit from ledger",
  );
  assert.equal((await currentGuest()).updated_at, check.updated_at);
  for (const amount of [170, 0]) {
    const result = await reception(secondOperator, check.updated_at, { _gift_amount: amount });
    assert.equal(result.error?.message, "GIFT_DETAILS_EXIST", "protect check metadata");
  }
  const kept = await readCheck();
  assert.equal(kept.deposited_on, "2026-01-12");
  assert.equal(kept.amount, 150);
  assert.equal(kept.notes, "QA");

  const reset = expectSuccess(
    await stranger.client.rpc("admin_set_subscription", {
      _event_id: owner.eventId,
      _action: "reset_trial",
    }),
    "admin resets trial",
  );
  assert.equal(reset.plan, "trial");
  assert.equal(reset.premium_expires_at, null, "reset clears premium expiry");
  expectSuccess(
    await stranger.client.rpc("admin_set_subscription", {
      _event_id: owner.eventId,
      _action: "grant_premium",
      _months: 1,
    }),
    "admin regrants premium",
  );

  expectSuccess(
    await admin
      .from("subscriptions")
      .update({
        trial_expires_at: new Date(Date.now() - 86400000).toISOString(),
        premium_expires_at: new Date(Date.now() - 86400000).toISOString(),
      })
      .eq("event_id", owner.eventId),
    "local expired setup",
  );
  expectBlocked(
    await owner.client
      .from("vendors")
      .update({ is_required: true })
      .eq("id", remainingVendor.id)
      .select("id"),
    "expired owner cannot change vendor readiness",
  );
  const expiredRevision = (await currentGuest()).updated_at;
  for (const patch of [arrival, giftPatch]) {
    assert.equal((await reception(owner.client, expiredRevision, patch)).error?.code, "42501");
  }
  const visibleExpenses = expectSuccess(
    await owner.client.from("expenses").select("id").eq("event_id", owner.eventId),
    "expired read",
  );
  assert.equal(visibleExpenses.length, 6, "expired event remains readable");
  assert.equal(
    expectSuccess(
      await owner.client.from("event_budget_plans").select("amount").eq("event_id", owner.eventId),
      "expired plan remains readable",
    ).length,
    1,
  );
  expectBlocked(
    await owner.client
      .from("event_budget_plans")
      .update({ amount: 4000 })
      .eq("event_id", owner.eventId)
      .select("event_id"),
    "expired plan update blocked",
  );
  assert.equal(
    expectSuccess(
      await owner.client.rpc("list_workspace_rsvps", { _event_id: owner.eventId }),
      "expired RSVP remains readable",
    ).find((row) => row.guest_id === guestId)?.status,
    "confirmed",
  );
  expectBlocked(
    await owner.client.rpc("set_guest_rsvp_state", {
      _guest_id: guestId,
      _status: "declined",
      _confirmed_count: 0,
    }),
    "expired workspace RSVP edit blocked",
  );
  const expiredPublicRsvp = expectSuccess(
    await publicClient.rpc("get_public_rsvp", { _token: issuedLink[0].token }),
    "public RSVP is read-only after expiry",
  );
  assert.equal(expiredPublicRsvp[0].can_submit, false);
  assert.equal(expiredPublicRsvp[0].link_status, "subscription_expired");
  expectBlocked(
    await publicClient.rpc("submit_public_rsvp", {
      _token: issuedLink[0].token,
      _confirmed_count: 0,
    }),
    "public RSVP submit blocked after expiry",
  );
  expectBlocked(
    await owner.client
      .from("expenses")
      .insert({ event_id: owner.eventId, name: "QA expired", category: "QA", price: 10 })
      .select("id")
      .single(),
    "expired create blocked",
  );
  expectBlocked(
    await owner.client
      .from("expenses")
      .update({ name: "QA expired update" })
      .eq("id", expenseIds[0])
      .select("id"),
    "expired update blocked",
  );
  expectBlocked(
    await owner.client.from("expenses").delete().eq("id", expenseIds[0]).select("id"),
    "expired delete blocked",
  );
} finally {
  const cleanupErrors = [];
  for (const userId of createdUsers.reverse()) {
    const roleRemoved = await admin
      .from("user_roles")
      .delete()
      .eq("user_id", userId)
      .eq("role", "admin");
    if (roleRemoved.error) cleanupErrors.push(`role cleanup: ${roleRemoved.error.message}`);
    const removed = await admin.auth.admin.deleteUser(userId);
    if (removed.error) cleanupErrors.push(`user cleanup: ${removed.error.message}`);
  }
  assert.deepEqual(cleanupErrors, [], "local QA users must be removed");
  assert.equal(
    expectSuccess(await admin.from("event_budget_plans").select("event_id"), "event plan cleanup")
      .length,
    0,
  );
  assert.equal(
    expectSuccess(
      await admin.from("expense_budget_targets").select("expense_id"),
      "expense plan cleanup",
    ).length,
    0,
  );
}

console.log(
  "Local Supabase API QA passed: Trial, Premium, Expired, cross-tenant, financial plans, guest categories, gifts, RSVP status and role capabilities, vendors, workspace invitations, two-client reception refresh",
);
