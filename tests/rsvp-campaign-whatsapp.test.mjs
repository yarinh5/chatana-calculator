import assert from "node:assert/strict";
import { test } from "node:test";
import { createWhatsAppTemplateTransport } from "../supabase/functions/_shared/rsvp-campaign-whatsapp.ts";

const phone = "972501001111";
const link = "https://wedding.example.test/rsvp/private";
const job = {
  senderSource: "couple",
  senderId: "internal-sender",
  quoteId: "internal-quote",
  attemptKey: "internal-attempt",
  phone: "+" + phone,
  template: "שלום $שם_פרטי $קישור",
  body: "שלום יעל " + link,
  parameters: ["יעל", link],
};
const approved = {
  senderSource: job.senderSource,
  senderId: job.senderId,
  quoteId: job.quoteId,
  sourceTemplate: job.template,
  accountId: "103",
  phoneNumberId: "207",
  name: "wedding_invite",
  language: "he",
  status: "APPROVED",
  body: "שלום {{1}} {{2}}",
};
const id = "wamid.HBgLIzEyMzQ1Njc4OTAVAgA=";
const response = {
  messaging_product: "whatsapp",
  contacts: [{ input: phone, wa_id: phone }],
  messages: [{ id, message_status: "accepted" }],
};
const accepted = { kind: "accepted", providerMessageId: id };
const unresolved = { kind: "timeout" };
const rejected = { kind: "rejected" };

function client(postTemplate, resolve = () => approved) {
  return createWhatsAppTemplateTransport({
    concurrency: 1,
    timeoutMs: 1000,
    resolve,
    postTemplate,
  });
}
function submit(postTemplate, signal = new AbortController().signal) {
  return client(postTemplate).submit(job, signal);
}

test("only the configured sender route and verified positional template reach the client", async () => {
  for (const senderSource of ["central", "couple"]) {
    const route =
      senderSource === "central"
        ? { accountId: "12", phoneNumberId: "21" }
        : { accountId: "103", phoneNumberId: "207" };
    const requested = [],
      posts = [];
    const signal = new AbortController().signal;
    const transport = client(
      async (...args) => {
        posts.push(args);
        return Response.json(response);
      },
      (scope) => {
        requested.push(scope);
        return { ...approved, ...route, senderSource };
      },
    );
    assert.deepEqual(await transport.submit({ ...job, senderSource }, signal), accepted);
    assert.deepEqual(requested, [{ senderId: job.senderId, quoteId: job.quoteId, senderSource }]);
    assert.deepEqual(posts, [
      [
        route,
        {
          messaging_product: "whatsapp",
          type: "template",
          to: phone,
          template: {
            name: approved.name,
            language: { code: "he" },
            components: [
              { type: "body", parameters: job.parameters.map((text) => ({ type: "text", text })) },
            ],
          },
        },
        signal,
      ],
    ]);
  }
});

test("a valid approval cannot send a truncated or oversized Israeli subscriber number", async () => {
  let posts = 0;
  const transport = client(async () => {
    posts++;
    return Response.json(response);
  });
  for (const phone of ["+97250234567", "+97272234567", "+972323456789"]) {
    assert.deepEqual(
      await transport.submit({ ...job, phone }, new AbortController().signal),
      rejected,
    );
  }
  assert.equal(posts, 0);
});

test("missing or mismatched approval, route and source never reach the provider", async () => {
  let attempts = 0;
  const post = async () => {
    attempts++;
    return Response.json(response);
  };
  for (const resolve of [
    () => null,
    () => {
      throw Error(link);
    },
    ...[
      { senderId: "different" },
      { phoneNumberId: " 99" },
      { accountId: null },
      { phoneNumberId: "" },
      { quoteId: "different" },
      { senderSource: "central" },
      { body: "שלום {{2}} {{1}}" },
      { status: "PAUSED" },
    ].map((change) => () => ({ ...approved, ...change })),
  ]) {
    assert.deepEqual(
      await client(post, resolve).submit(job, new AbortController().signal),
      rejected,
    );
  }
  assert.deepEqual(await submit(post, AbortSignal.abort()), unresolved);
  const interrupted = new AbortController();
  const transport = client(post, () => {
    interrupted.abort();
    return approved;
  });
  assert.deepEqual(await transport.submit(job, interrupted.signal), unresolved);
  assert.equal(attempts, 0);
});

test("held and paused responses bind one WhatsApp ID and leave progress to the webhook", async () => {
  for (const message of [
    { id },
    { id, message_status: "accepted" },
    { id, message_status: "held_for_quality_assessment" },
    { id, message_status: "paused" },
  ]) {
    assert.deepEqual(
      await submit(async () => Response.json({ ...response, messages: [message] })),
      accepted,
    );
  }
  assert.deepEqual(await submit(async () => Response.json({ messages: [{ id }] })), accepted);
  assert.deepEqual(
    await submit(async () => Response.json({ ...response, contacts: [{ input: job.phone }] })),
    accepted,
  );
});

test("template refusal is final only for a definite error with no submission evidence", async () => {
  for (const code of [132000, 132001, 132012, 132015, 132016]) {
    const error = {
      code,
      message: link,
      error_data: { messaging_product: "whatsapp", details: phone },
    };
    assert.deepEqual(await submit(async () => Response.json({ error }, { status: 400 })), rejected);
    for (const reply of [
      Response.json({ error }, { status: 503 }),
      Response.json({ error }, { status: 200 }),
      Response.json({ error, ...response }, { status: 400 }),
      Response.json({ error, contacts: response.contacts }, { status: 400 }),
      Response.json({ error, messaging_product: "other" }, { status: 400 }),
      Response.json(
        { error: { code, error_data: { messaging_product: "other" } } },
        { status: 400 },
      ),
    ])
      assert.deepEqual(await submit(async () => reply), unresolved);
  }
});

test("ambiguous results never leak data, bind a wrong ID, or automatically retry", async () => {
  const cases = [
    null,
    {},
    { ...response, messaging_product: "other" },
    { ...response, error: { code: 132000 } },
    ...[
      [],
      [{ input: phone + "1" }],
      [{ input: phone, wa_id: phone + "1" }],
      [...response.contacts, ...response.contacts],
    ].map((contacts) => ({ ...response, contacts })),
    ...[
      [],
      [{ id }, { id: "wamid.two" }],
      [{ id, errors: [] }],
      [{ id, message_status: "failed" }],
      ...[null, phone, "wamid.", "wamid." + link, "wamid.\n" + id, "wamid." + "x".repeat(512)].map(
        (id) => [{ id }],
      ),
    ].map((messages) => ({ ...response, messages })),
  ];
  const attempts = [
    ...cases.map((value) => () => Response.json(value)),
    () => new Response("{"),
    () => Response.json({ error: { code: 1 } }, { status: 400 }),
    () => Response.json(response, { status: 502 }),
    () => {
      throw Error(link);
    },
  ];
  for (const attempt of attempts) {
    let calls = 0;
    assert.deepEqual(
      await submit(async () => {
        calls++;
        return attempt();
      }),
      unresolved,
    );
    assert.equal(calls, 1);
  }
  const controller = new AbortController();
  assert.deepEqual(
    await submit(async () => {
      controller.abort();
      return Response.json(response);
    }, controller.signal),
    unresolved,
  );
});
