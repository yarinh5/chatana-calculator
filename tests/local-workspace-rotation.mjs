// node tests/local-workspace-rotation.mjs <isolated sync directory> [Playwright root] --realtime
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync stack");
const { API_URL, service, account, checked, cleanupAccounts } = localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");

try {
  const owner = await account();
  const other = await account();
  const collaborator = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const [{ event_id: second }] = await other.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const request = { ...scope, _email: collaborator.email, _role: "editor" };
  const pending = () => owner.rpc("list_pending_event_invitations", scope);
  const members = () => owner.rpc("list_workspace_members", scope);
  const issue = async () => (await owner.rpc("create_event_invitation", request))[0];
  const renew = (actor, row) =>
    actor.client.rpc("reissue_event_invitation", { _invitation_id: row.invitation_id });
  const accept = (actor, row) => actor.client.rpc("accept_event_invitation", { _token: row.token });
  const invalid = async (actor, row) => {
    const result = await accept(actor, row);
    assert.ok(!result.data && result.error?.message === "INVITATION_INVALID");
  };
  const first = await issue();
  const denied = await renew(other, first);
  assert.ok(!denied.data && denied.error?.message === "FORBIDDEN_WORKSPACE_MANAGE");
  const pair = await Promise.all([renew(owner, first), renew(owner, first)]);
  assert.equal(pair.filter((row) => row.error?.message === "INVITATION_NOT_PENDING").length, 1);
  const winner = pair.find((row) => !row.error)?.data?.[0];
  assert.ok(
    winner?.token && winner.invitation_id !== first.invitation_id && winner.token !== first.token,
  );
  assert.equal(
    await owner.rpc("revoke_event_invitation", { _invitation_id: first.invitation_id }),
    false,
  );
  const [current] = await owner.rpc("create_event_invitation", {
    ...request,
    _email: " " + collaborator.email.toUpperCase() + " ",
    _role: "viewer",
  });
  assert.equal(new Set([first.invitation_id, winner.invitation_id, current.invitation_id]).size, 3);
  assert.equal((await pending()).length, 1);
  assert.equal((await pending())[0].invitation_id, current.invitation_id);
  const audit = checked(
    await service
      .from("workspace_permission_events")
      .select("action,invitation_id,details")
      .eq("event_id", event_id),
    "local invitation history",
  );
  assert.equal(audit.length, 3);
  for (const [previous, next] of [
    [first, winner],
    [winner, current],
  ]) {
    const entry = audit.find((r) => r.invitation_id === next.invitation_id);
    assert.equal(entry?.action, "invitation_reissued");
    assert.equal(entry.details.previous_invitation_id, previous.invitation_id);
    await invalid(collaborator, previous);
  }
  assert.ok([first, winner, current].every((row) => !JSON.stringify(audit).includes(row.token)));
  await invalid(other, current);
  const [joined] = checked(await accept(collaborator, current), "accept current invitation");
  assert.equal(joined.role, "viewer");
  await invalid(collaborator, current);
  const repeat = await owner.client.rpc("create_event_invitation", request);
  assert.ok(!repeat.data && repeat.error?.message === "WORKSPACE_ALREADY_MEMBER");
  assert.equal((await members())[0].role, "viewer");
  assert.equal((await pending()).length, 0);
  console.log("PASS concurrent renewal, stale revoke, repeat issue, audit, membership and receipt");

  // A historical pending link may already exist when the account becomes a member.
  await owner.rpc("remove_event_member", { _member_id: joined.member_id });
  const legacy = await issue();
  const member = checked(
    await service
      .from("event_members")
      .insert({
        event_id,
        user_id: collaborator.id,
        role: "guest_manager",
      })
      .select("id")
      .single(),
    "local pre-existing member",
  );
  await invalid(collaborator, legacy);
  assert.equal((await members())[0].role, "guest_manager");
  const duplicate = await renew(owner, legacy);
  assert.ok(!duplicate.data && duplicate.error?.message === "WORKSPACE_ALREADY_MEMBER");
  const [elsewhere] = await other.rpc("create_event_invitation", { ...request, _event_id: second });
  const trial = checked(
    await service
      .from("subscriptions")
      .select("trial_expires_at")
      .eq("event_id", event_id)
      .single(),
    "read local trial",
  );
  const expiry = async (time) =>
    checked(
      await service
        .from("subscriptions")
        .update({ trial_expires_at: time })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "change local trial",
    );
  await expiry(new Date(Date.now() - 86400000).toISOString());
  const expired = await renew(owner, legacy);
  assert.ok(!expired.data && expired.error?.message === "WORKSPACE_READ_ONLY");
  assert.equal(await owner.rpc("remove_event_member", { _member_id: member.id }), true);
  assert.equal((await pending()).length, 0);
  assert.equal((await members()).length, 0);
  await invalid(collaborator, legacy);
  const [unrelated] = await other.rpc("list_pending_event_invitations", { _event_id: second });
  assert.equal(unrelated.invitation_id, elsewhere.invitation_id);
  await expiry(trial.trial_expires_at);
  const again = await issue();
  const [rejoined] = checked(await accept(collaborator, again), "deliberate re-invite");
  assert.notEqual(rejoined.member_id, member.id);
  assert.equal(rejoined.role, "editor");
  assert.equal(
    (await collaborator.rpc("get_my_invitation_acceptance", { _token: current.token })).length,
    0,
  );
  console.log("PASS expired removal closes legacy link in this event only, explicit re-invite");
} finally {
  await cleanupAccounts();
}
