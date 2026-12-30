// Uses only the isolated local Auth fixture. Pass --realtime for wedding-os-qa-sync.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
const { account, checked, service, cleanupAccounts } = localAuthFixture(false);
let cascade;
try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const viewer = await account();
  const editor = await account();
  const erase = (who, _expenses, _payments = []) =>
    who.client.rpc("delete_workspace_expenses", { _event_id: event_id, _expenses, _payments });
  const add = async (name) =>
    checked(
      await owner.client
        .from("expenses")
        .insert({ name, category: "photo", price: 99, event_id })
        .select("id,updated_at")
        .single(),
      "expense",
    );
  const denied = async (request, status = 403) => {
    const result = await request;
    assert.equal(
      result.status,
      status,
      "Unexpected response: " + (result.error?.code ?? "success"),
    );
    assert.equal(result.data, null);
  };
  const trial = await add("trial");
  const simple = await add("plain");
  checked(
    await owner.client
      .from("expenses")
      .delete()
      .eq("event_id", event_id)
      .eq("id", simple.id)
      .select("id")
      .single(),
    "legacy ordinary trial",
  );
  await denied(erase(viewer, [trial]));
  for (const [role, user] of [
    ["viewer", viewer],
    ["editor", editor],
  ]) {
    const [{ token }] = await owner.rpc("create_event_invitation", {
      _event_id: event_id,
      _role: role,
      _email: user.email,
    });
    await user.rpc("accept_event_invitation", { _token: token });
  }
  await denied(erase(viewer, [trial]));
  await denied(erase(owner, [trial, trial]), 400);
  await denied(erase(owner, []), 400);
  const [{ event_id: otherId }] = (await viewer.rpc("list_my_workspace_access")).filter(
    (r) => r.event_id !== event_id,
  );
  const foreign = checked(
    await viewer.client
      .from("expenses")
      .insert({ name: "another event", category: "photo", price: 55, event_id: otherId })
      .select("id,updated_at")
      .single(),
    "other expense",
  );
  await denied(erase(owner, [trial, foreign]), 409);
  assert.equal(checked(await erase(editor, [trial]), "delete ordinary trial"), 1);
  const day = 86400000;
  async function plan(value) {
    const date = (n) => new Date(Date.now() + n * day).toISOString();
    const active = value === "premium";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: active ? "premium" : "trial",
          premium_started_at: active ? date(0) : null,
          premium_expires_at: active ? date(1) : null,
          trial_started_at: date(-30),
          trial_expires_at: date(value === "expired" ? -1 : 1),
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "set plan",
    );
  }
  await plan("premium");
  const rows = checked(
    await owner.client
      .from("expenses")
      .insert(
        Array.from({ length: 101 }, (_, i) => ({
          event_id,
          category: "photo",
          name: "bulk " + i,
          price: 12,
        })),
      )
      .select("id,updated_at"),
    "bulk",
  );
  assert.equal(rows.length, 101);
  const expense_id = rows.at(-1).id;
  const targets = () => owner.client.from("expense_budget_targets");
  const createTarget = async () =>
    checked(
      await targets().insert({ expense_id, amount: 12 }).select("version,updated_at").single(),
      "target",
    );
  const first = await createTarget();
  const snapshot = ({ version, updated_at }) => [
    ...rows.slice(0, -1),
    { ...rows.at(-1), target_version: version, target_updated_at: updated_at },
  ];
  checked(
    await targets().delete().eq("expense_id", expense_id).select("expense_id").single(),
    "clear target",
  );
  const current = await createTarget();
  assert.equal(first.version, current.version);
  assert.notEqual(first.updated_at, current.updated_at);
  await denied(erase(owner, snapshot(first)), 409);
  const set = snapshot(current);
  const paymentFields = "id,expense_id,updated_at";
  const p = checked(
    await owner.client
      .from("expense_payments")
      .insert({ expense_id, amount: 1.11 })
      .select(paymentFields)
      .single(),
    "new payment",
  );
  await denied(erase(editor, set), 409);
  const p2 = checked(
    await owner.client
      .from("expense_payments")
      .update({ amount: 2.22 })
      .eq("id", p.id)
      .select(paymentFields)
      .single(),
    "new revision",
  );
  await denied(erase(owner, set, [p]), 409);
  await denied(erase(owner, set, [p2, p2]), 409);
  const activate = async (is_active) =>
    checked(
      await service
        .from("profiles")
        .update({ is_active })
        .eq("id", editor.id)
        .select("id")
        .single(),
      "change editor status",
    );
  await activate(false);
  await denied(erase(editor, set, [p2]));
  await activate(true);
  assert.equal(
    checked(
      await owner.client.from("expenses").select("id").eq("event_id", event_id),
      "all retained",
    ).length,
    101,
  );
  await plan("expired");
  await denied(erase(owner, set, [p2]));
  await plan("trial");
  await denied(erase(owner, set, [p2]));
  await denied(
    owner.client
      .from("expenses")
      .delete()
      .eq("id", expense_id)
      .eq("event_id", event_id)
      .select("id"),
  );
  assert.equal(
    checked(
      await service.from("expense_payments").select("id").eq("id", p.id).single(),
      "payment retained",
    ).id,
    p.id,
  );
  await plan("premium");
  assert.equal(checked(await erase(editor, set, [p2]), "approved bulk"), 101);
  await denied(erase(owner, set, [p2]), 409);
  assert.deepEqual(
    checked(await owner.client.from("expenses").select("id").eq("event_id", event_id), "bulk gone"),
    [],
  );
  assert.equal(
    checked(
      await viewer.client.from("expenses").select("id").eq("id", foreign.id).single(),
      "unrelated retained",
    ).id,
    foreign.id,
  );
  const linked = async () => {
    const row = await add("linked");
    checked(
      await owner.client.from("expense_payments").insert({ expense_id: row.id, amount: 10 }),
      "add linked payment",
    );
    return row.id;
  };
  const direct = await linked();
  checked(
    await owner.client
      .from("expenses")
      .delete()
      .eq("event_id", event_id)
      .eq("id", direct)
      .select("id")
      .single(),
    "legacy valid premium",
  );
  cascade = await linked();
  await plan("trial");
  // Clean up collaborators and remove the owner with a paid expense still present.
} finally {
  await cleanupAccounts();
}
assert.deepEqual(
  checked(
    await service.from("expense_payments").select("id").eq("expense_id", cascade),
    "owner cascade",
  ),
  [],
);
console.log(
  "PASS Trial, cross-event, viewer, editor, suspended, target replacement, payments, expiry, atomic 101-row reset, replay and owner cleanup",
);
