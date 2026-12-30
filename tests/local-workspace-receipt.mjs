// node tests/local-workspace-receipt.mjs <wedding-os-qa-auth directory> [Playwright package root]
// Uses only the Auth fixture's loopback API. No browser, mail or invitation URLs.
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, account, checked, cleanupAccounts, service } = localAuthFixture(true);
const anon = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const receipt = "get_my_invitation_acceptance";

async function expectReceipt(actor, token, expectedId, label) {
  const rows = await actor.rpc(receipt, { _token: token });
  // Avoid printing any unexpected response fields, even on a failed assertion.
  assert.ok(Array.isArray(rows) && rows.length === (expectedId ? 1 : 0), label);
  if (expectedId) {
    assert.ok(Object.keys(rows[0]).length === 1 && rows[0].event_id === expectedId, label);
  }
}

try {
  const owner = await account();
  const member = await account();
  const peer = await account();
  const [{ event_id: eventId }] = await owner.rpc("list_my_workspace_access");
  const invite = async (actor) => {
    const [row] = await owner.rpc("create_event_invitation", {
      _event_id: eventId,
      _email: actor.email,
      _role: "editor",
    });
    return row;
  };
  const { token, invitation_id: invitationId } = await invite(member);
  await expectReceipt(member, token, null, "pending");
  const [{ member_id: memberId }] = await member.rpc("accept_event_invitation", { _token: token });
  await expectReceipt(member, token, eventId, "accepted by this account");
  const unknown = (token.startsWith("A") ? "B" : "A") + token.slice(1);
  await expectReceipt(member, unknown, null, "unknown token");
  await expectReceipt(owner, token, null, "owner");
  const denied = await anon.rpc(receipt, { _token: token });
  assert.ok(
    denied.data === null && ["42501", "PGRST202"].includes(denied.error?.code),
    "anonymous execution denied",
  );

  const other = await invite(peer);
  await peer.rpc("accept_event_invitation", { _token: other.token });
  await expectReceipt(peer, token, null, "other member of the same event");
  await expectReceipt(member, other.token, null, "other invitation for the same event");
  await expectReceipt(peer, other.token, eventId, "peer's own receipt");
  checked(
    await service
      .from("event_invitations")
      .update({ expires_at: new Date(Date.now() - 60000).toISOString() })
      .eq("event_id", eventId)
      .eq("id", other.invitation_id)
      .select("id")
      .single(),
    "expire peer invitation",
  );
  await expectReceipt(peer, other.token, null, "expired after acceptance");

  assert.equal(
    await owner.rpc("update_event_member_role", { _member_id: memberId, _role: "viewer" }),
    true,
  );
  await expectReceipt(member, token, eventId, "changed role");
  const replay = await member.client.rpc("accept_event_invitation", { _token: token });
  assert.ok(replay.data === null && replay.error?.message === "INVITATION_INVALID", "replay");
  const members = await owner.rpc("list_workspace_members", { _event_id: eventId });
  assert.equal(members.find((row) => row.member_id === memberId)?.role, "viewer");
  const audit = checked(
    await service
      .from("workspace_permission_events")
      .select("id")
      .eq("event_id", eventId)
      .eq("invitation_id", invitationId)
      .eq("action", "invitation_accepted"),
    "acceptance audit",
  );
  assert.equal(audit.length, 1);

  for (const actor of [member, owner]) {
    for (const active of [false, true]) {
      checked(
        await service
          .from("profiles")
          .update({ is_active: active })
          .eq("id", actor.id)
          .select("id")
          .single(),
        "toggle fixture profile",
      );
      await expectReceipt(member, token, active ? eventId : null, "profile status");
    }
  }
  assert.equal(await owner.rpc("remove_event_member", { _member_id: memberId }), true);
  await expectReceipt(member, token, null, "removed member");
  const rejoin = await invite(member);
  await member.rpc("accept_event_invitation", { _token: rejoin.token });
  await expectReceipt(member, token, null, "removed then re-invited");
  await expectReceipt(member, rejoin.token, eventId, "new membership");
} finally {
  await cleanupAccounts();
}
console.log("PASS invitation receipt scope, replay denial, role, expiry, suspension and removal");
