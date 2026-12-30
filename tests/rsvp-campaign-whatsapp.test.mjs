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

const credential = {
  senderId: job.senderId,
  senderSource: job.senderSource,
  accountId: approved.accountId,
  phoneNumberId: approved.phoneNumberId,
  readAccessToken: () => "fake.couple-credential",
};

function client(send, resolve = () => approved, resolveRegistration = () => credential) {
  return createWhatsAppTemplateTransport({
    concurrency: 1,
    timeoutMs: 1000,
    graphVersion: "v23.0",
    resolve,
    resolveRegistration,
    send,
  });
}
function submit(send, signal = new AbortController().signal) {
  return client(send).submit(job, signal);
}

test("template preflight checks the exact sender and body without credentials or network", () => {
  const { senderId, senderSource, quoteId, template } = job;
  const scope = { senderId, senderSource, quoteId, template };
  let calls = 0;
  const unused = () => {
    calls++;
    return null;
  };
  const accepts = (resolve) =>
    client(unused, resolve, () => ({
      ...credential,
      readAccessToken: unused,
    })).canPrepareTemplate(scope);
  assert.equal(
    accepts(() => approved),
    true,
  );
  for (const patch of [
    { senderId: "wrong" },
    { senderSource: "central" },
    { quoteId: "old" },
    { status: "PAUSED" },
    { accountId: "" },
    { phoneNumberId: "wrong" },
    { body: "שלום {{2}} {{1}}" },
    { body: "הזמנה {{1}} {{2}}" },
    { language: "" },
  ])
    assert.equal(
      accepts(() => ({ ...approved, ...patch })),
      false,
    );
  assert.equal(
    accepts(() => null),
    false,
  );
  assert.equal(
    accepts(() => {
      throw Error("private registry details");
    }),
    false,
  );
  assert.equal(calls, 0);
});

test("a matching registration is required before pricing and rechecked without fallback at handoff", async () => {
  let reads = 0;
  let posts = 0;
  for (const senderSource of ["central", "couple"]) {
    const { senderId, quoteId, template } = job;
    const scope = { senderId, senderSource, quoteId, template };
    const route = {
      senderId,
      senderSource,
      accountId: approved.accountId,
      phoneNumberId: approved.phoneNumberId,
    };
    const active = {
      ...route,
      readAccessToken() {
        reads++;
        return "fake";
      },
    };
    let current = active;
    const lookups = [];
    const transport = client(
      async () => {
        posts++;
        return Response.json(response);
      },
      () => ({ ...approved, senderSource }),
      (input) => {
        lookups.push(input);
        if (current === undefined) throw Error("private");
        return current;
      },
    );
    for (const invalid of [
      null,
      undefined,
      { ...active, readAccessToken: null },
      { ...active, senderId: "other" },
      { ...active, senderSource: senderSource === "central" ? "couple" : "central" },
      { ...active, accountId: "205" },
      { ...active, phoneNumberId: "987" },
    ]) {
      current = active;
      assert.equal(transport.canPrepareTemplate(scope), true);
      current = invalid;
      assert.deepEqual(
        await transport.submit({ ...job, senderSource }, new AbortController().signal),
        rejected,
      );
      assert.equal(transport.canPrepareTemplate(scope), "sender_unavailable");
    }
    assert.ok(lookups.length > 0);
    for (const input of lookups) assert.deepEqual(input, route);
  }
  assert.deepEqual([reads, posts], [0, 0]);
});

test("only the configured sender route and verified positional template reach the client", async () => {
  for (const senderSource of ["central", "couple"]) {
    const route =
      senderSource === "central"
        ? { accountId: "12", phoneNumberId: "21" }
        : { accountId: "103", phoneNumberId: "207" };
    const requested = [],
      credentials = [],
      posts = [];
    const sender = { ...route, senderId: job.senderId, senderSource };
    const accessToken = "fake." + senderSource + "-credential";
    const signal = new AbortController().signal;
    const transport = client(
      async (request) => {
        posts.push(request);
        return Response.json(response);
      },
      (scope) => {
        requested.push(scope);
        return { ...approved, ...route, senderSource };
      },
      (scope) => {
        credentials.push(scope);
        return { ...sender, readAccessToken: () => accessToken };
      },
    );
    assert.deepEqual(await transport.submit({ ...job, senderSource }, signal), accepted);
    assert.deepEqual(requested, [{ senderId: job.senderId, quoteId: job.quoteId, senderSource }]);
    assert.deepEqual(credentials, [sender]);
    assert.equal(posts.length, 1);
    const [request] = posts;
    assert.ok(request instanceof Request);
    assert.equal(
      request.url,
      "https://graph.facebook.com/v23.0/" + route.phoneNumberId + "/messages",
    );
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.equal(request.cache, "no-store");
    assert.equal(request.referrerPolicy, "no-referrer");
    assert.deepEqual(Object.fromEntries(request.headers), {
      authorization: "Bearer " + accessToken,
      "content-type": "application/json",
    });
    assert.deepEqual(await request.json(), {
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
    });
  }
});

test("the transport requires an explicit sender registry, version and HTTP client", () => {
  const options = {
    concurrency: 1,
    timeoutMs: 1000,
    graphVersion: "v23.0",
    resolve: () => approved,
    resolveRegistration: () => credential,
    send: async () => Response.json(response),
  };
  for (const invalid of [
    { send: undefined },
    { resolveRegistration: undefined },
    ...[null, "", "23.0", "v23.0/", "v23.0?x=", "v23.0/../v2.0"].map((graphVersion) => ({
      graphVersion,
    })),
  ]) {
    assert.throws(
      () => createWhatsAppTemplateTransport({ ...options, ...invalid }),
      /Missing|Invalid/,
    );
  }
});

test("an absent, malformed or misrouted credential rejects locally before the HTTP handoff", async () => {
  let calls = 0;
  for (const lookup of [
    () => null,
    () => {
      throw Error(credential.readAccessToken());
    },
    ...[
      { accountId: "104" },
      { phoneNumberId: "208" },
      { senderSource: "central" },
      { senderId: "someone-else" },
      { readAccessToken: () => "" },
      { readAccessToken: () => null },
      { readAccessToken: () => "invalid\r\nheader" },
      { readAccessToken: () => "two tokens" },
      {
        readAccessToken: () => {
          throw Error("unavailable");
        },
      },
    ].map((edit) => () => ({ ...credential, ...edit })),
  ]) {
    const transport = client(
      async () => {
        calls++;
        return Response.json(response);
      },
      () => approved,
      lookup,
    );
    assert.deepEqual(await transport.submit(job, new AbortController().signal), rejected);
  }
  assert.equal(calls, 0);
});

test("aborting during or after sender lookup cannot start a later request or replay a POST", async () => {
  const controller = new AbortController();
  const requests = [];
  const send = async (request) => {
    requests.push(request);
    controller.abort();
    return Response.json(response);
  };
  const skipped = new AbortController();
  const before = client(
    send,
    () => approved,
    () => {
      skipped.abort();
      return credential;
    },
  );
  assert.deepEqual(await before.submit(job, skipped.signal), unresolved);
  assert.equal(requests.length, 0);
  assert.deepEqual(await submit(send, controller.signal), unresolved);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
});

test("a redirect, lost connection or authorization error is unresolved without a second request", async () => {
  for (const reply of [
    () => Response.redirect("https://example.invalid/", 307),
    () => {
      throw new Error(credential.readAccessToken());
    },
    () => Response.json({ error: { code: 190 } }, { status: 401 }),
  ]) {
    let posts = 0;
    assert.deepEqual(
      await submit(async () => {
        posts++;
        return reply();
      }),
      unresolved,
    );
    assert.equal(posts, 1);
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
