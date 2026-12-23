// Called only by local-campaign-queue.mjs after its isolated QA stack checks.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CONTACT_BATCH_SIZE, contactImportPayload } from "../src/lib/contact-import-request.ts";

const draft = {
  selectionKind: "all",
  category: "",
  side: "משותף",
  manualGuestIds: [],
  senderSource: "couple",
  template: "היי $שם_פרטי, $שמות_הזוג · $שם_האולם · $תאריך_החתונה $קישור",
  coupleNames: "עומר ויעל",
  venueName: "גן האלונים",
  weddingDate: "2029-05-03",
};
const quoteFields = [
  "quoteId",
  "recipientCount",
  "senderSource",
  "scheduledAtMs",
  "expiresAtMs",
  "totalMinor",
  "currency",
  "draftVersion",
];

export async function checkSavedAudience({
  account,
  ok,
  sql,
  capacity,
  remaining,
  service,
  anon,
  store,
  origin,
  policyFor,
  createCampaignStore,
}) {
  const fresh = () => createCampaignStore(service, origin);

  async function importGroups({ c, eid }, count, start = 0) {
    const names = ["דנה", "עמית", "יהלי", "ליאור", "שחר"];
    const people = [];
    for (let offset = 0; offset < count; offset += CONTACT_BATCH_SIZE) {
      const contacts = Array.from(
        { length: Math.min(CONTACT_BATCH_SIZE, count - offset) },
        (_, i) => {
          const n = start + offset + i;
          return contactImportPayload(
            {
              _event_id: eid,
              _request_id: randomUUID(),
              _full_name: "משפחת בדיקה " + n,
              _phone: "+97250" + (3000000 + n),
              _side: "משותף",
              _group_size: 1 + (n % 3),
            },
            names[n % names.length],
          );
        },
      );
      const rows = ok(
        await c.rpc("import_workspace_contacts", { _event_id: eid, _contacts: contacts }),
      );
      assert.equal(rows.length, contacts.length);
      for (const [index, row] of rows.entries()) {
        assert.ok(row.input_index === index && row.outcome === "created" && row.imported_guest_id);
        const person = contacts[index];
        people.push({
          guestId: row.imported_guest_id,
          fullName: person._full_name,
          phone: person._phone,
          firstName: person._first_name,
        });
      }
    }
    return people;
  }

  async function offerFor(owner, count) {
    const { c, eid, actor } = owner;
    const people = await importGroups(owner, count);
    const [saved] = ok(
      await c.rpc("save_workspace_rsvp_campaign_draft", {
        _event_id: eid,
        _expected_version: null,
        _draft: draft,
      }),
    );
    const scope = { eventId: eid, actorId: actor, draftVersion: saved.version };
    // Leave an extra slot so a growing audience cannot fail solely for lack of capacity.
    const capacityId = capacity(eid, count + 1);
    const senderId = randomUUID();
    const quoteId = randomUUID();
    const evidence = policyFor(
      people.map(({ guestId, phone }) => ({ guestId, consentedPhone: phone })).reverse(),
    );
    const eligible = new Set(people.map((person) => person.guestId));
    let scheduled;
    const policy = {
      ...evidence,
      async quote(request) {
        assert.ok(
          request.actorId === actor &&
            request.eventId === eid &&
            request.draftVersion === scope.draftVersion,
        );
        assert.ok(
          request.senderSource === draft.senderSource && request.template === draft.template,
        );
        assert.ok(
          request.variables.coupleNames === draft.coupleNames &&
            request.variables.venueName === draft.venueName,
        );
        assert.ok(
          request.guestIds.length === count &&
            new Set(request.guestIds).size === count &&
            request.guestIds.every((id) => eligible.has(id)),
        );
        scheduled = request.scheduledAtMs;
        return {
          quoteId,
          senderId,
          capacityId,
          totalMinor: 123,
          currency: "ILS",
          expiresAtMs: Date.now() + 120000,
        };
      },
    };
    const quote = await store.quoteDraft(scope, policy);
    assert.ok(
      Object.keys(quote).length === quoteFields.length &&
        quoteFields.every((key) => Object.hasOwn(quote, key)),
      "Only quote metadata may leave the server",
    );
    assert.ok(
      quote.recipientCount === count &&
        quote.quoteId === quoteId &&
        quote.draftVersion === scope.draftVersion,
    );
    assert.ok(
      quote.senderSource === draft.senderSource &&
        quote.totalMinor === 123 &&
        quote.currency === "ILS",
    );
    assert.ok(
      quote.scheduledAtMs === scheduled &&
        quote.scheduledAtMs <= Date.now() &&
        quote.expiresAtMs > Date.now(),
    );
    const approval = {
      confirmed: true,
      quoteId,
      recipientCount: count,
      totalMinor: 123,
      currency: "ILS",
    };
    const readOffers = () =>
      sql(
        "select to_jsonb(o)::text from private.rsvp_campaign_offers o where o.event_id='" +
          eid +
          "'",
      );
    const offer = readOffers();
    assert.ok(offer.length > 0, "A fresh server process must be able to retrieve the quote");
    const privateValues = [
      draft.template,
      draft.venueName,
      draft.coupleNames,
      "/rsvp/",
      ...people.flatMap((p) => [p.phone, p.fullName, p.firstName]),
    ];
    function checkPrivacy(text) {
      assert.ok(
        privateValues.every((value) => !text.includes(value)),
        "Unexpected personal data in quote or stored offer",
      );
    }
    checkPrivacy(offer);
    checkPrivacy(JSON.stringify(quote));

    function assertUncommitted() {
      assert.equal(remaining(capacityId), count + 1);
      assert.equal(
        sql("select count(*) from private.rsvp_campaign_runs where event_id='" + eid + "'"),
        "0",
      );
      assert.equal(
        sql(
          "select count(*) from public.guest_rsvp_links l join public.guests g on g.id=l.guest_id where g.event_id='" +
            eid +
            "'",
        ),
        "0",
      );
    }
    assertUncommitted();
    return {
      scope,
      approval,
      evidence,
      people,
      senderId,
      capacityId,
      assertUncommitted,
      readOffers,
      checkPrivacy,
    };
  }

  const owner = await account();
  const other = await account();
  const offer = await offerFor(owner, 105);
  const { scope, approval, evidence, people, senderId, capacityId } = offer;
  for (const [request, ack] of [
    [{ ...scope, actorId: other.actor }, approval],
    [scope, { ...approval, totalMinor: approval.totalMinor + 1 }],
    [scope, { ...approval, confirmed: false }],
  ]) {
    await assert.rejects(fresh().confirmDraft(request, ack, evidence));
    offer.assertUncommitted();
  }

  // Each confirmation knows only the approval and fresh consent policy, never the original quote callback.
  const race = await Promise.allSettled(
    Array.from({ length: 3 }, () => fresh().confirmDraft(scope, approval, evidence)),
  );
  const fulfilled = race
    .filter((entry) => entry.status === "fulfilled")
    .map((entry) => entry.value);
  const winners = fulfilled.filter((result) => result?.messages?.length);
  assert.equal(winners.length, 1, "Exactly one worker should receive outbound messages");
  const [{ messages, claims, queue }] = winners;
  assert.equal(messages.length, people.length);
  assert.equal(claims.length, people.length);
  assert.equal(fulfilled.flatMap((result) => result?.claims ?? []).length, people.length);
  assert.equal(queue.jobs.length, people.length);
  assert.equal(remaining(capacityId), 1);
  const persisted = offer.readOffers();
  offer.checkPrivacy(persisted);
  const tokens = new Set();
  const byGuest = new Map(people.map((person) => [person.guestId, person]));
  for (const message of messages) {
    const person = byGuest.get(message.guestId);
    assert.ok(person && byGuest.delete(message.guestId), "Unknown or duplicate recipient");
    const prefix =
      "היי " + person.firstName + ", עומר ויעל · גן האלונים · 03/05/2029 " + origin + "/rsvp/";
    assert.ok(
      message.phone === person.phone &&
        message.senderId === senderId &&
        message.body.startsWith(prefix),
      "Wrong personalized destination, content or sender",
    );
    const token = message.body.slice(prefix.length);
    assert.ok(
      /^[A-Za-z0-9_-]{43}$/.test(token) && !tokens.has(token) && !persisted.includes(token),
      "Invalid, repeated or persisted RSVP token",
    );
    tokens.add(token);
    const { data, error } = await anon.rpc("get_public_rsvp", { _token: token });
    assert.ok(
      !error &&
        data?.length === 1 &&
        data[0].link_status === "active" &&
        data[0].can_submit &&
        data[0].guest_name === person.fullName,
      "Link does not open the intended group",
    );
  }
  assert.equal(byGuest.size, 0);
  assert.equal(
    sql(
      "select count(*) from public.guest_rsvp_links l join public.guests g on g.id=l.guest_id where g.event_id='" +
        owner.eid +
        "'",
    ),
    String(people.length),
  );
  console.log(
    "PASS imported contacts to saved draft, private offer, explicit approval, single claim and 105 personal RSVP links",
  );

  for (const grow of [true, false]) {
    const actor = grow ? other : await account();
    const changed = await offerFor(actor, 2);
    let mutated = false;
    await assert.rejects(
      fresh().confirmDraft(changed.scope, changed.approval, {
        async verify(request) {
          if (grow) await importGroups(actor, 1, 20);
          else
            assert.ok(
              ok(
                await actor.c.rpc("delete_workspace_guest", {
                  _guest_id: changed.people[0].guestId,
                }),
              ),
            );
          mutated = true;
          return changed.evidence.verify(request);
        },
      }),
    );
    assert.ok(mutated, "The audience must change while verification is in progress");
    changed.assertUncommitted();
  }
  console.log(
    "PASS saved all-groups audience changes during verification reject without reservation or links",
  );
  const lost = await offerFor(await account(), 2);
  const interrupted = createCampaignStore(
    {
      async rpc(name, params) {
        const response = await service.rpc(name, params);
        if (name === "commit_campaign_batch" && !response.error) throw Error("lost response");
        return response;
      },
    },
    origin,
  );
  await assert.rejects(
    interrupted.confirmDraft(lost.scope, lost.approval, lost.evidence),
    /storage failed: commit_campaign_batch/,
  );
  const lookup = () => fresh().draftStatus(lost.scope, lost.approval.quoteId);
  const after = await lookup();
  assert.ok(after.claimed && !after.cancelled && after.recipients === 2 && after.attempts === 2);
  assert.deepEqual(after.counts, {
    queued: 2,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    cancelled: 0,
  });
  lost.checkPrivacy(JSON.stringify(after));
  assert.equal(
    await fresh().draftStatus({ ...lost.scope, actorId: other.actor }, lost.approval.quoteId),
    null,
  );
  assert.equal(
    await fresh().draftStatus(
      { ...lost.scope, draftVersion: lost.scope.draftVersion + 1 },
      lost.approval.quoteId,
    ),
    null,
  );
  assert.equal(remaining(lost.capacityId), 1);
  await assert.rejects(fresh().confirmDraft(lost.scope, lost.approval, lost.evidence));
  assert.deepEqual(await lookup(), after);
  assert.equal(remaining(lost.capacityId), 1);
  console.log(
    "PASS lost approval response recovered without another claim, delivery assertion or disclosure",
  );
}
