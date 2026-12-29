import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createWhatsAppStatusHandler } from "../supabase/functions/_shared/rsvp-campaign-webhook.ts";

const endpoint = "https://wedding.example.test/status";
const appSecret = randomUUID();
const verifyToken = randomUUID();
const now = 1_800_000_000;
const central = { account: "11111111111111111", phone: "101", id: randomUUID() };
const couple = { account: "22222222222222222", phone: "202", id: randomUUID() };
const privateText = "פרטי הזמנה סינתטיים";
const recipient = "972500000000";

function fixture(overrides = {}) {
  const calls = [];
  const rows = [];
  const handle = createWhatsAppStatusHandler({
    appSecret,
    verifyToken,
    maxAgeSeconds: 3600,
    maxFutureSkewSeconds: 30,
    now: () => now * 1000,
    async resolveSender(account, phone) {
      calls.push([account, phone]);
      return [central, couple].find((s) => s.account === account && s.phone === phone)?.id ?? null;
    },
    store: {
      async receiveStatuses(batch) {
        rows.push(...batch);
        return true;
      },
    },
    ...overrides,
  });
  return { handle, calls, rows };
}

function status(id, status, time = now) {
  return { id, status, timestamp: String(time), recipient_id: recipient };
}
function entry(sender, statuses) {
  const value = {
    messaging_product: "whatsapp",
    metadata: { phone_number_id: sender.phone, display_phone_number: recipient },
    statuses,
  };
  return { id: sender.account, changes: [{ field: "messages", value }] };
}
function body(...entries) {
  return JSON.stringify({ object: "whatsapp_business_account", entry: entries }, null, 2);
}
function signature(raw, secret = appSecret) {
  return "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
}
function post(raw, signed = signature(raw), contentType = "application/json; charset=utf-8") {
  const headers = new Headers({ "Content-Type": contentType });
  if (signed !== null) headers.set("X-Hub-Signature-256", signed);
  return new Request(endpoint, { method: "POST", headers, body: raw });
}
async function checkResponse(response, code) {
  assert.equal(response.status, code);
  const text = await response.text();
  for (const sensitive of [
    appSecret,
    verifyToken,
    privateText,
    recipient,
    "wamid.",
    central.id,
    couple.id,
  ])
    assert.ok(!text.includes(sensitive), "Webhook response disclosed private input");
}

test("webhook configuration requires separate secrets and valid time bounds", () => {
  for (const config of [
    { appSecret: undefined },
    { appSecret: "  " },
    { verifyToken: undefined },
    { verifyToken: "" },
    { verifyToken: appSecret },
    { maxAgeSeconds: -1 },
    { maxAgeSeconds: Number.NaN },
    { maxFutureSkewSeconds: -1 },
    { maxFutureSkewSeconds: Infinity },
  ])
    assert.throws(() => fixture(config));
});

test("reject a malformed signed batch before resolving or updating valid entries", async () => {
  const { handle, calls, rows } = fixture();
  const valid = entry(central, [status("wamid.A", "sent")]);
  for (const invalid of [
    status("wamid.B", "read", "tomorrow"),
    status("wamid. B", "read"),
    status("wamid.B", "read", ""),
  ]) {
    await checkResponse(await handle(post(body(valid, entry(couple, [invalid])))), 400);
  }
  await checkResponse(await handle(post(Buffer.from([0xff]))), 400);
  assert.deepEqual({ calls, rows }, { calls: [], rows: [] });
});

test("body limit applies to both announced and unannounced lengths", async () => {
  const { handle, calls, rows } = fixture();
  const overLimit = 3 * 1024 * 1024 + 1;
  const announced = post(body(entry(central, [status("wamid.A", "sent")])));
  announced.headers.set("content-length", String(overLimit));
  await checkResponse(await handle(announced), 413);
  const streamed = post(Buffer.alloc(overLimit, 0x20));
  assert.equal(streamed.headers.has("content-length"), false);
  await checkResponse(await handle(streamed), 413);
  assert.deepEqual({ calls, rows }, { calls: [], rows: [] });
});

test("only an unambiguous subscription challenge with the verification token is echoed", async () => {
  const { handle, calls, rows } = fixture();
  const query = {
    "hub.mode": "subscribe",
    "hub.verify_token": verifyToken,
    "hub.challenge": "314159",
  };
  const get = (params) => handle(new Request(endpoint + "?" + params));
  const ok = await get(new URLSearchParams(query));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type"), /^text\/plain/i);
  assert.equal(await ok.text(), query["hub.challenge"]);
  for (const key of Object.keys(query)) {
    const params = new URLSearchParams(query);
    params.delete(key);
    await checkResponse(await get(params), 403);
    params.append(key, query[key]);
    params.append(key, query[key]);
    await checkResponse(await get(params), 403);
  }
  await checkResponse(await get(new URLSearchParams({ ...query, "hub.mode": "unsubscribe" })), 403);
  await checkResponse(
    await get(new URLSearchParams({ ...query, "hub.verify_token": appSecret })),
    403,
  );
  assert.deepEqual({ calls, rows }, { calls: [], rows: [] });
});

test("authentication covers the original bytes before any JSON parsing or sender lookup", async () => {
  const { handle, calls, rows } = fixture();
  const raw = body(entry(central, [status("wamid.A", "sent")]));
  const compact = JSON.stringify(JSON.parse(raw));
  assert.notEqual(raw, compact);
  for (const signed of [null, "sha256=oops", signature(raw, verifyToken), signature(compact)])
    await checkResponse(await handle(post(raw, signed)), 401);
  await checkResponse(await handle(post("{", signature(raw))), 401);
  await checkResponse(await handle(post("{")), 400);
  await checkResponse(await handle(post('{"object":"whatsapp_business_account","entry":{}}')), 400);
  await checkResponse(await handle(post(raw, signature(raw), "text/plain")), 415);
  await checkResponse(await handle(new Request(endpoint, { method: "PUT" })), 405);
  assert.deepEqual({ calls, rows }, { calls: [], rows: [] });
});

test("signed entries and changes resolve each sending account and number, never client-supplied routing", async () => {
  const { handle, rows } = fixture();
  const first = entry(central, [
    {
      ...status("wamid.A", "sent"),
      senderId: couple.id,
      eventId: randomUUID(),
      guestId: randomUUID(),
    },
    status("wamid.B", "delivered"),
  ]);
  first.changes.push(entry(central, [status("wamid.C", "read")]).changes[0]);
  const second = entry(couple, [
    { ...status("wamid.D", "failed"), errors: [{ title: privateText }] },
  ]);
  const wrongPair = entry({ ...central, phone: couple.phone }, [status("wamid.E", "sent")]);
  const raw = Buffer.from(body(first, wrongPair, second) + "\n");
  await checkResponse(await handle(post(raw)), 200);
  assert.deepEqual(
    rows.sort((a, b) => a.providerMessageId.localeCompare(b.providerMessageId)),
    [
      { senderId: central.id, providerMessageId: "wamid.A", status: "sent" },
      { senderId: central.id, providerMessageId: "wamid.B", status: "delivered" },
      { senderId: central.id, providerMessageId: "wamid.C", status: "read" },
      { senderId: couple.id, providerMessageId: "wamid.D", status: "failed" },
    ],
  );
});

test("incoming text, other changes, unsupported statuses and out-of-window events never update delivery", async () => {
  const { handle, rows } = fixture();
  const incoming = entry(central);
  incoming.changes[0].value.messages = [
    { type: "text", text: { body: privateText }, from: recipient },
  ];
  const unrelated = entry(central, [status("wamid.A", "delivered")]);
  unrelated.changes[0].field = "account_update";
  const ignored = entry(central, [
    status("wamid.B", "deleted"),
    status("wamid.C", "read", now - 3601),
    status("wamid.D", "sent", now + 31),
  ]);
  const raw = body(incoming, unrelated, ignored);
  await checkResponse(await handle(post(raw, signature(raw), "application/json")), 200);
  assert.deepEqual(rows, []);
});

test("temporary routing and storage failures ask for a retry without exposing message data", async () => {
  const raw = body(entry(central, [status("wamid.A", "read")]));
  async function unavailable() {
    throw new Error([appSecret, privateText, recipient, central.id].join(" "));
  }
  for (const services of [
    { resolveSender: unavailable },
    { store: { receiveStatuses: unavailable } },
    { store: { receiveStatuses: async () => false } },
  ]) {
    const { handle } = fixture(services);
    await checkResponse(await handle(post(raw)), 503);
  }
});
