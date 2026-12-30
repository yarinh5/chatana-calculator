// node tests/local-gift-integrity.mjs <isolated QA directory> [Playwright root] [--realtime]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { account, cleanupAccounts } = localAuthFixture(false);
try {
  const owner = await account();
  const other = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [{ id: guestId }] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "QA gift integrity",
  });
  const fields = {
    ...scope,
    _gift_id: randomUUID(),
    _guest_id: guestId,
    _expected_version: null,
    _member_id: null,
    _amount: 375.45,
    _payment_method: null,
    _received_on: null,
    _check_due_on: null,
    _deposit_status: "not_applicable",
    _deposited_on: null,
    _notes: null,
  };
  const save = "save_guest_gift";
  const pending = { _payment_method: "צ'ק", _deposit_status: "pending" };
  const deposited = { ...pending, _deposit_status: "deposited", _deposited_on: "2024-02-29" };

  async function checkBalance(received, pendingAmount, undated) {
    const [row] = await owner.rpc("get_event_gift_balance", scope);
    assert.equal(row.recorded_agorot, received + pendingAmount);
    assert.equal(row.pending_checks_agorot, pendingAmount);
    assert.equal(row.received_agorot, received);
    assert.equal(row.undated_agorot, undated);
    assert.equal(row.future_gifts_agorot, 0);
    assert.equal(row.paid_agorot, null);
  }

  const reject = async (client, payload, code, action = save) => {
    const { data, error } = await client.rpc(action, payload);
    assert.equal(error?.code, code, action + " rejection");
    assert.equal(data, null);
  };
  await reject(other.client, fields, "42501");
  const edit = { ...fields, _expected_version: 1 };
  for (const base of [fields, edit]) {
    for (const invalid of [
      { _deposit_status: "pending" },
      { ...deposited, _payment_method: null },
      { ...pending, _payment_method: "מזומן" },
      { _received_on: "-infinity" },
      { ...pending, _check_due_on: "infinity" },
      { ...deposited, _deposited_on: "infinity" },
      { _received_on: "0001-12-31 BC" },
      { ...pending, _check_due_on: "10000-01-01" },
      { ...deposited, _deposited_on: "10000-01-01" },
    ]) {
      await reject(owner.client, { ...base, ...invalid }, "23514");
    }
    if (base === fields) {
      await checkBalance(0, 0, 0);
      const [created] = await owner.rpc(save, fields);
      assert.deepEqual(created, { id: fields._gift_id, version: 1 });
      await reject(owner.client, fields, "23505");
    }
    await checkBalance(37545, 0, 37545);
  }

  // Failed edits keep both the original version and the cash balance.
  const [held] = await owner.rpc(save, { ...edit, ...pending });
  assert.equal(held.version, 2);
  await checkBalance(0, 37545, 0);
  const remove = { ...scope, _gift_id: fields._gift_id, _expected_version: 1 };
  await reject(owner.client, edit, "PT409");
  await reject(owner.client, remove, "PT409", "delete_guest_gift");
  const [paid] = await owner.rpc(save, { ...edit, ...deposited, _expected_version: held.version });
  assert.equal(paid.version, 3);
  await checkBalance(37545, 0, 0);
  assert.equal(
    await owner.rpc("delete_guest_gift", { ...remove, _expected_version: paid.version }),
    true,
  );
  await checkBalance(0, 0, 0);
} finally {
  await cleanupAccounts();
}
console.log("PASS gift integrity, dates, balances, stale edits, replay and event isolation");
