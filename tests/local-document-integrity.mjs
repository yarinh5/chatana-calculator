// node tests/local-document-integrity.mjs <wedding-os-qa-sync directory> <Playwright root> --realtime
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Requires the disposable sync stack");
const { API_URL, service, chromium, checked, account, cleanupAccounts } = localAuthFixture(false);
assert.ok(API_URL === "http://127.0.0.1:45321");
const bucket = "wedding-documents";
const fixtures = service.storage.from(bucket);
const remaining = new Set();
let eventId;

// Produce genuine files without network access or user-selected documents.
async function samples() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent("<p>QA</p><canvas width='2' height='2'></canvas>");
    const files = [{ type: "application/pdf", bytes: await page.pdf() }];
    for (const type of ["image/png", "image/jpeg", "image/webp"]) {
      const url = await page.locator("canvas").evaluate((el, mime) => el.toDataURL(mime), type);
      assert.ok(url.startsWith("data:" + type + ";base64,"));
      files.push({ type, bytes: Buffer.from(url.split(",")[1], "base64") });
    }
    return files;
  } finally {
    await browser.close();
  }
}

try {
  const files = await samples();
  const owner = await account();
  [{ event_id: eventId }] = await owner.rpc("list_my_workspace_access");
  const storage = owner.client.storage.from(bucket);
  const list = () => owner.rpc("list_event_documents", { _event_id: eventId });
  const rejected = [];

  async function verify({ type, bytes }, mismatch) {
    const id = randomUUID();
    const ref = { _event_id: eventId, _document_id: id };
    const path = eventId + "/" + id;
    remaining.add(path);
    const [reservation] = await owner.rpc("begin_event_document_upload", {
      ...ref,
      _title: "QA",
      _category: "contract",
      _note: null,
      _file_name: "qa." + type.split("/")[1],
      _file_size: bytes.length,
      _mime_type: type,
      _vendor_id: null,
      _expense_id: null,
      _payment_id: null,
    });
    assert.ok(reservation.object_path === path && reservation.state === "pending");
    const finish = "finalize_event_document_upload";
    assert.equal(await owner.rpc(finish, ref), false, "Missing file cannot be finalized");
    const payload = mismatch === "short" ? bytes.subarray(0, bytes.length - 1) : bytes;
    const contentType = mismatch === "mime" ? "image/jpeg" : type;
    checked(await storage.upload(path, payload, { contentType, upsert: false }), "upload");
    const [{ metadata }] = checked(await fixtures.list(eventId), "inspect fixture metadata");
    assert.equal(metadata.size, payload.length);
    assert.equal(metadata.mimetype, contentType);

    const { data, error } = await owner.client.rpc(finish, ref);
    const [doc] = await list();
    assert.ok(doc.id === id);
    const read = await storage.download(path);
    if (mismatch) {
      const refused = error?.code === "22023" && error.message === "DOCUMENT_FILE_MISMATCH";
      const hidden = !!read.error && !read.data;
      const safe = refused && data === null && doc.state === "pending" && hidden;
      console.log(safe ? "PASS" : "FAIL", mismatch, {
        expected: type,
        expectedBytes: bytes.length,
        observed: metadata.mimetype,
        storedBytes: metadata.size,
        finalized: data === true,
        state: doc.state,
        readable: !hidden,
      });
      if (!safe) rejected.push(mismatch);
    } else {
      assert.ok(!error && data === true && doc.state === "ready");
      assert.equal(await owner.rpc(finish, ref), true, "Retry must be idempotent");
      assert.equal((await list()).length, 1);
      const downloaded = await checked(read, "download").arrayBuffer();
      assert.ok(bytes.equals(Buffer.from(downloaded)), "Stored content must match");
      console.log("PASS", type, metadata.size, "bytes, finalize, retry and download");
    }
    const [deletion] = await owner.rpc("begin_event_document_delete", ref);
    assert.ok(deletion.object_path === path);
    checked(await storage.remove([path]), "delete fixture");
    assert.equal(await owner.rpc("finalize_event_document_delete", ref), true);
    assert.equal((await list()).length, 0);
    assert.equal(checked(await fixtures.list(eventId), "verify removal").length, 0);
    remaining.delete(path);
  }

  for (const file of files) await verify(file);
  const png = files.find((file) => file.type === "image/png");
  await verify(png, "short");
  await verify(png, "mime");
  assert.deepEqual(rejected, [], "Invalid files must remain pending and unreadable");
} finally {
  try {
    if (remaining.size) checked(await fixtures.remove([...remaining]), "remove test files");
  } finally {
    await cleanupAccounts();
  }
  for (const path of remaining)
    assert.equal(
      checked(await service.rpc("complete_document_cleanup", { _object_path: path }), "cleanup"),
      true,
    );
  if (eventId) assert.equal(checked(await fixtures.list(eventId), "confirm cleanup").length, 0);
  console.log("PASS fixture cleanup");
}
