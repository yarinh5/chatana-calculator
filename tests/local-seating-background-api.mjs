// node tests/local-seating-background-api.mjs <wedding-os-qa directory>
// Use a freshly reset disposable local stack. Listing the outbox also sweeps expired uploads.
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
const paths = new Set();
const bucket = (client) => client.storage.from("wedding-documents");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function checked({ error, data }, label) {
  if (error) throw Error(label + " failed (" + (error.code ?? error.status ?? "unknown") + ")");
  return data;
}
function denied({ error, status }, label) {
  assert.ok(error && [400, 401, 403, 404, 409, 422].includes(status ?? error.status), label);
}
async function account() {
  const email = "qa-background-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create local user",
  );
  const client = createClient(API_URL, ANON_KEY, options);
  const fixture = { id: user.id, client, email };
  users.push(fixture);
  checked(await client.auth.signInWithPassword({ email, password }), "local sign in");
  const event = checked(
    await client.from("events").select("id").eq("owner_id", user.id).single(),
    "own event",
  );
  fixture.eventId = event.id;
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
function image(eventId) {
  const id = randomUUID();
  const path = eventId + "/seating/" + id;
  paths.add(path);
  return { eventId, path, background: { id, fit: "contain", scale: 0.5, opacity: 0.1 } };
}
function begin(client, file) {
  return client.rpc("begin_seating_background_upload", {
    _event_id: file.eventId,
    _image_id: file.background.id,
  });
}
function upload(client, path, bytes = png, contentType = "image/png") {
  return bucket(client).upload(path, bytes, { contentType, upsert: false });
}
async function stage(client, file) {
  assert.equal(checked(await begin(client, file), "reserve background"), false);
  checked(await upload(client, file.path), "upload background");
  assert.equal(checked(await begin(client, file), "confirm upload"), true);
}
async function readable(client, path) {
  const blob = checked(await bucket(client).download(path), "read authorized image");
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(png), "original bytes preserved");
}
async function unreadable(client, path, label) {
  denied(await bucket(client).download(path), label);
}
async function immutable(client, path) {
  const changed = Buffer.concat([png, Buffer.from("changed")]);
  denied(
    await bucket(client).upload(path, changed, {
      contentType: "image/png",
      upsert: true,
    }),
    "upsert denied",
  );
  denied(await bucket(client).update(path, changed, { contentType: "image/png" }), "update denied");
  // Storage may report a successful delete with zero affected rows under RLS.
  const result = await bucket(client).remove([path]);
  if (result.error) denied(result, "delete denied");
  else assert.equal(result.data?.length, 0, "no deleted object");
  await readable(client, path);
}
function layout(eventId, name) {
  return { eventId, id: randomUUID(), version: null, name };
}
function save(client, row, background) {
  return client.rpc("save_seating_layout", {
    _event_id: row.eventId,
    _layout_id: row.id,
    _expected_version: row.version,
    _name: row.name,
    _activate: false,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [],
      tables: [],
      assignments: [],
      ...(background === undefined ? {} : { background }),
    },
  });
}
async function persist(client, row, background) {
  const [saved] = checked(await save(client, row, background), "save layout");
  assert.ok(saved.id === row.id && saved.version === (row.version ?? 0) + 1, "layout version");
  return { ...row, version: saved.version };
}
const list = (client, eventId) => client.rpc("list_seating_layouts", { _event_id: eventId });
async function verify(client, row, background) {
  const rows = checked(await list(client, row.eventId), "list layouts");
  const found = rows.find((candidate) => candidate.id === row.id);
  assert.ok(found && found.version === row.version && found.name === row.name, "saved layout");
  if (background) assert.deepEqual(found.plan.background, background);
  else assert.ok(!Object.hasOwn(found.plan, "background"), "empty background omitted");
}

async function privateDocument(owner, manager, eventId) {
  const id = randomUUID();
  const path = eventId + "/" + id;
  paths.add(path);
  const [doc] = checked(
    await owner.rpc("begin_event_document_upload", {
      _event_id: eventId,
      _document_id: id,
      _title: "QA document",
      _category: "other",
      _note: null,
      _file_name: "qa.png",
      _file_size: png.length,
      _mime_type: "image/png",
      _vendor_id: null,
      _expense_id: null,
      _payment_id: null,
    }),
    "reserve ordinary document",
  );
  assert.ok(doc.object_path === path);
  denied(await upload(manager, path), "seating editor cannot fill a document reservation");
  checked(await upload(owner, path), "upload ordinary document");
  assert.equal(
    checked(
      await owner.rpc("finalize_event_document_upload", {
        _event_id: eventId,
        _document_id: id,
      }),
      "finalize ordinary document",
    ),
    true,
  );
  await readable(owner, path);
  denied(await manager.rpc("list_event_documents", { _event_id: eventId }), "private metadata");
  await unreadable(manager, path, "seating editor cannot read documents");
  return path;
}

async function cleanupJobs() {
  const rows = checked(
    await service.rpc("list_pending_document_cleanup", { _limit: 100 }),
    "read outbox",
  );
  return new Set(rows.map((row) => row.object_path).filter((path) => paths.has(path)));
}
async function deleteEvent(fixture) {
  const result = checked(
    await service
      .from("events")
      .delete()
      .eq("id", fixture.eventId)
      .eq("owner_id", fixture.id)
      .select("id")
      .single(),
    "delete test event",
  );
  assert.ok(result.id === fixture.eventId);
  fixture.eventId = null;
}
async function cleanup() {
  const errors = [];
  const attempt = async (label, action) => {
    try {
      await action();
    } catch (cause) {
      errors.push(label + " (" + (cause?.code ?? cause?.status ?? cause?.name) + ")");
    }
  };
  for (const fixture of users) {
    if (fixture.eventId) await attempt("event", () => deleteEvent(fixture));
  }
  if (paths.size) {
    for (const path of paths) {
      await attempt("storage", async () => {
        const { data, error } = await bucket(service).remove([path]);
        if (error && Number(error.status ?? error.statusCode) !== 404) throw error;
        if (data) assert.ok(data.length <= 1);
      });
    }
    for (const path of paths) {
      await attempt("outbox", async () => {
        assert.equal(
          checked(await service.rpc("complete_document_cleanup", { _object_path: path }), "ack"),
          true,
        );
      });
    }
    await attempt("outbox verification", async () => assert.equal((await cleanupJobs()).size, 0));
  }
  for (const fixture of users.reverse()) {
    await attempt("user", async () =>
      checked(await service.auth.admin.deleteUser(fixture.id), "remove test user"),
    );
  }
  assert.deepEqual(errors, [], "local cleanup");
}

try {
  const host = await account();
  const owner = host.client;
  const { eventId } = host;
  const managerUser = await account();
  const viewerUser = await account();
  const outsider = await account();
  const manager = managerUser.client;
  const viewer = viewerUser.client;
  const managerId = await invite(host, managerUser, "guest_manager");
  await invite(host, viewerUser, "viewer");
  assert.equal(
    checked(await owner.rpc("subscription_status", { _event_id: eventId }), "owner plan"),
    "trial_active",
  );
  const document = await privateDocument(owner, manager, eventId);
  const primary = await persist(owner, layout(eventId, "Primary"));
  await verify(viewer, primary);
  const first = image(eventId);
  denied(await upload(manager, first.path), "unreserved seating path");
  for (const actor of [anon, outsider.client, viewer]) {
    denied(await begin(actor, image(eventId)), "no background reservations without editing");
    denied(await save(actor, primary, null), "no layout editing");
  }
  assert.equal(checked(await begin(owner, first), "reserve owner image"), false);
  denied(await begin(manager, first), "another editor cannot take over a pending reservation");
  for (const actor of [anon, outsider.client, viewer, manager]) {
    denied(await upload(actor, first.path), "only reserving editor may upload");
  }
  denied(await save(owner, primary, first.background), "no missing blob");
  await verify(owner, primary);
  checked(await upload(owner, first.path), "owner upload");
  assert.equal(checked(await begin(owner, first), "retry reservation after upload"), true);
  for (const actor of [owner, manager, viewer]) {
    await unreadable(actor, first.path, "unlinked blob hidden");
  }
  denied(await save(manager, primary, first.background), "other editor cannot adopt pending image");
  await verify(owner, primary);
  const linked = await persist(owner, primary, first.background);
  for (const actor of [owner, manager, viewer]) {
    await verify(actor, linked, first.background);
    await readable(actor, first.path);
  }
  for (const actor of [anon, outsider.client]) {
    denied(await list(actor, eventId), "no foreign layout metadata");
    await unreadable(actor, first.path, "no foreign image");
  }
  await immutable(owner, first.path);

  const foreign = image(outsider.eventId);
  await stage(outsider.client, foreign);
  await persist(outsider.client, layout(outsider.eventId, "Other event"), foreign.background);
  await readable(outsider.client, foreign.path);
  await unreadable(owner, foreign.path, "foreign image");
  denied(await save(owner, linked, foreign.background), "foreign background reference");
  const legacy = await persist(owner, linked);
  await verify(manager, legacy, first.background);
  const stale = await save(owner, linked, null);
  assert.equal(stale.error?.code, "PT409", "stale detach rejected");
  for (const invalid of [
    { fit: "stretch" },
    { scale: 0.49 },
    { scale: 2.51 },
    { opacity: 0.09 },
    { opacity: 1.01 },
    { opacity: "1" },
    { scale: null },
    { id: null },
    { id: randomUUID() },
  ]) {
    denied(
      await save(owner, { ...legacy, name: "Must roll back" }, { ...first.background, ...invalid }),
      "invalid metadata",
    );
  }
  await verify(owner, legacy, first.background);
  await readable(viewer, first.path);
  const duplicate = await persist(manager, layout(eventId, "Duplicate"), first.background);
  let cleared = await persist(owner, legacy, null);
  await verify(viewer, cleared);
  await verify(viewer, duplicate, first.background);
  await readable(viewer, first.path);
  assert.equal(
    checked(
      await manager.rpc("delete_seating_layout", {
        _layout_id: duplicate.id,
        _expected_version: duplicate.version,
      }),
      "delete last reference",
    ),
    true,
  );
  await unreadable(viewer, first.path, "last layout reference removed");
  await unreadable(owner, first.path, "creator has no exception after unlink");
  const restored = await persist(owner, cleared, first.background);
  await readable(viewer, first.path);
  cleared = await persist(owner, restored, null);
  await unreadable(viewer, first.path, "removed again after undo");

  const wrongType = image(eventId);
  assert.equal(checked(await begin(manager, wrongType), "reserve for MIME check"), false);
  const pdf = await upload(
    manager,
    wrongType.path,
    Buffer.from("%PDF-1.4\n%%EOF"),
    "application/pdf",
  );
  if (pdf.error) denied(pdf, "PDF storage rejection");
  else denied(await save(manager, cleared, wrongType.background), "PDF cannot be a background");
  await verify(owner, cleared);
  const second = image(eventId);
  await stage(manager, second);
  await unreadable(manager, second.path, "editor cannot read own pending image");
  denied(await save(owner, cleared, second.background), "owner cannot adopt pending image");
  const cover = { ...second.background, fit: "cover", scale: 2.5, opacity: 1 };
  const final = await persist(manager, cleared, cover);
  await verify(viewer, final, cover);
  await immutable(manager, second.path);
  await unreadable(manager, document, "seating background grants no document privileges");

  const beforeRemoval = image(eventId);
  assert.equal(checked(await begin(manager, beforeRemoval), "reserve before removal"), false);
  assert.equal(
    checked(await owner.rpc("remove_event_member", { _member_id: managerId }), "remove manager"),
    true,
  );
  denied(await upload(manager, beforeRemoval.path), "removed editor cannot finish upload");
  denied(await begin(manager, image(eventId)), "removed editor cannot reserve");
  denied(await list(manager, eventId), "removed editor has no layouts");
  await unreadable(manager, second.path, "removed editor cannot read own linked image");
  await readable(viewer, second.path);

  const beforeExpiry = image(eventId);
  assert.equal(checked(await begin(owner, beforeExpiry), "reserve before expiry"), false);
  checked(
    await service
      .from("subscriptions")
      .update({
        trial_started_at: new Date(Date.now() - 30 * 86400000).toISOString(),
        trial_expires_at: new Date(Date.now() - 86400000).toISOString(),
      })
      .eq("event_id", eventId)
      .select("event_id")
      .single(),
    "expire local trial",
  );
  denied(await begin(owner, image(eventId)), "expired owner cannot reserve");
  denied(await upload(owner, beforeExpiry.path), "expired owner cannot upload");
  denied(await save(owner, final, null), "expired owner cannot detach");
  await verify(owner, final, cover);
  await readable(owner, second.path);
  await readable(viewer, second.path);

  await deleteEvent(host);
  for (const actor of [owner, anon]) {
    denied(
      await actor.rpc("list_pending_document_cleanup", { _limit: 1 }),
      "service-only cleanup list",
    );
    denied(
      await actor.rpc("complete_document_cleanup", { _object_path: second.path }),
      "service-only cleanup ack",
    );
  }
  const jobs = await cleanupJobs();
  assert.ok(jobs.has(second.path) && jobs.has(document), "event cascade queued image and document");
  await unreadable(owner, second.path, "no access after event deletion");
  assert.equal(
    checked(
      await service.rpc("complete_document_cleanup", {
        _object_path: second.path,
      }),
      "retain cleanup job while blob exists",
    ),
    false,
  );
} catch (cause) {
  try {
    await cleanup();
  } catch (cleanupError) {
    console.error(cleanupError.actual);
  }
  throw cause;
}
await cleanup();
console.log(
  "PASS local seating background lifecycle, permissions, concurrency, outbox and cleanup",
);
