// Disposable wedding-os-qa-storage only. See DB-INTEGRATION-PENDING for ports,
// the local Edge runtime and pg_net. Never pass a hosted URL or real token.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";

const root = process.argv[2];
const config = readFileSync(resolve(root, "supabase/config.toml"), "utf8");
assert.ok(/^project_id\s*=\s*"wedding-os-qa-storage"\s*$/m.test(config));
const settings = { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] };
const database = "supabase_db_wedding-os-qa-storage";
const local = "http://127.0.0.1:46321";
const worker = local + "/functions/v1/document-cleanup";
const token = /^DOCUMENT_CLEANUP_TOKEN=([a-f0-9]{64})\s*$/m.exec(
  readFileSync(resolve(root, "edge.env.local"), "utf8"),
)?.[1];
assert.ok(token);
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = JSON.parse(
  execFileSync("supabase", ["status", "--workdir", root, "-o", "json"], settings),
);
assert.ok(API_URL === local && ANON_KEY && SERVICE_ROLE_KEY);
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const admin = createClient(local, SERVICE_ROLE_KEY, options);
const ids = new Set();
const data = ({ error, data }) => {
  if (error)
    throw Error("Local API request failed (" + (error.status ?? error.code ?? "unknown") + ")");
  return data;
};
function sql(input, role = "postgres", expectedFailure) {
  try {
    const result = execFileSync(
      "docker",
      [
        "exec",
        "-i",
        database,
        ...(role === "supabase_admin"
          ? ["sh", "-c", 'PGPASSWORD="$POSTGRES_PASSWORD" exec "$@"', "qa"]
          : []),
        "psql",
        "-XqtA",
        "-U",
        role,
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      { ...settings, input },
    ).trim();
    if (expectedFailure) throw Error("Did not reject");
    return result;
  } catch (error) {
    if (expectedFailure && String(error.stderr).includes(expectedFailure)) return;
    // Never include SQL parameters, user credentials or tokens in output.
    const code =
      /ERROR:\s+(CLEANUP_\w+|permission denied for [\w ]+|relation "[\w.]+?" does not exist)/.exec(
        String(error.stderr),
      )?.[1];
    throw Error("Local SQL check failed: " + (code ?? "unexpected result"));
  }
}
async function account() {
  const email = "qa-storage-" + randomUUID() + "@example.test",
    password = randomUUID() + randomUUID();
  const { user } = data(
    await admin.auth.admin.createUser({ email, password, email_confirm: true }),
  );
  ids.add(user.id);
  const client = createClient(local, ANON_KEY, options);
  data(await client.auth.signInWithPassword({ email, password }));
  return {
    client,
    id: user.id,
    event: data(await client.from("events").select("id").eq("owner_id", user.id).single()).id,
  };
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
async function stage({ client, event }, kind) {
  const id = randomUUID();
  const target = { _event_id: event };
  const path = event + (kind === "bg" ? "/seating/" : "/") + id;
  if (kind === "bg")
    data(await client.rpc("begin_seating_background_upload", { ...target, _image_id: id }));
  else
    data(
      await client.rpc("begin_event_document_upload", {
        ...target,
        _document_id: id,
        _title: "QA",
        _category: "other",
        _note: null,
        _file_name: "test.png",
        _file_size: png.length,
        _mime_type: "image/png",
        _vendor_id: null,
        _expense_id: null,
        _payment_id: null,
      }),
    );
  if (kind === "empty") return;
  data(
    await client.storage
      .from("wedding-documents")
      .upload(path, png, { contentType: "image/png", upsert: false }),
  );
  if (kind === "doc")
    assert.equal(
      data(await client.rpc("finalize_event_document_upload", { ...target, _document_id: id })),
      true,
    );
  return { id, path };
}
async function invoke(caller, action, payload) {
  return caller.client.functions.invoke("admin-actions", { body: { action, payload } });
}
const job = "wedding-document-cleanup";
const schedule = readFileSync("supabase/pending/document-cleanup-schedule.sql", "utf8").replace(
  "https://ehafotldengktjwzjkch.supabase.co/",
  "http://kong:8000/",
);
assert.ok(
  schedule.includes("http://kong:8000/functions/v1/document-cleanup") &&
    !schedule.includes("https:"),
);
const empty =
  "select (select count(*) from auth.users)+(select count(*) from storage.objects)+(select count(*) from private.document_cleanup_jobs)+(select count(*) from public.events)";
const sizes =
  "select (select count(*) from storage.objects),(select count(*) from private.document_cleanup_jobs)";
assert.equal(sql(empty), "0", "Use a fresh disposable stack");
assert.equal(sql(`select count(*) from cron.job where jobname='${job}'`), "0");
assert.equal(
  sql("select count(*) from vault.secrets where name='wedding_document_cleanup_token'"),
  "0",
);
const run = async (headers = {}) =>
  fetch(worker, { method: "POST", headers, redirect: "error", body: "{}" });
const auth = { "x-document-cleanup-token": token };
const otherToken = token === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
let operator;
try {
  console.log("Check isolated scheduler configuration and access");
  const before = sql(
    "select has_column_privilege('anon','net.http_request_queue','headers','select')",
  );
  if (before === "t") sql(schedule, "postgres", "CLEANUP_SCHEDULER_UNSAFE_GRANTS");
  // Confined to this empty local stack. The actual installer does not change ACLs.
  sql(
    "revoke select,update on net.http_request_queue from public,anon,authenticated;",
    "supabase_admin",
  );
  sql(schedule, "postgres", "CLEANUP_SCHEDULER_NOT_CONFIGURED");
  sql(`select vault.create_secret('${otherToken}', 'wedding_document_cleanup_token')`);
  sql(schedule);
  assert.equal(sql(`select schedule from cron.job where jobname='${job}'`), "17 * * * *");
  sql(`select cron.alter_job(jobid,active:=false) from cron.job where jobname='${job}'`);
  assert.equal(sql("select private.request_document_cleanup(false) is null"), "t");
  assert.equal(
    sql(
      "select count(*) from unnest(array['anon','authenticated','service_role']) r where has_function_privilege(r,'private.request_document_cleanup(boolean)','execute')",
    ),
    "0",
  );
  sql(
    "begin;grant select(headers) on net.http_request_queue to anon; set local role postgres; select private.request_document_cleanup(false);rollback;",
    "supabase_admin",
    "CLEANUP_SCHEDULER_UNSAFE_GRANTS",
  );

  console.log("Check 100 failures cannot hide the next job");
  assert.equal(
    sql(`begin;
    insert into private.document_cleanup_jobs(object_path,queued_at) select gen_random_uuid()::text,now()-interval '1 hour' from generate_series(1,100);
    insert into private.document_cleanup_jobs(object_path) values('next-job');
    set local role service_role;
    do $$begin perform public.record_document_cleanup_failure(j.object_path) from public.list_pending_document_cleanup(100) j;end;$$;
    select count(*) from public.list_pending_document_cleanup(100) where object_path='next-job';
    rollback;`),
    "1",
  );

  const owner = await account();
  const live = await stage(owner, "doc");
  const stale = await stage(owner, "bg");
  const recent = await stage(owner, "bg");
  const linked = await stage(owner, "bg");
  data(
    await owner.client.rpc("save_seating_layout", {
      _event_id: owner.event,
      _layout_id: randomUUID(),
      _expected_version: null,
      _name: "QA",
      _activate: false,
      _plan: {
        hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
        tables: [],
        objects: [],
        assignments: [],
        background: { id: linked.id, fit: "contain", scale: 1, opacity: 0.5 },
      },
    }),
  );
  sql(
    `update private.seating_background_files set unlinked_at=now()-interval '25 hours' where image_id='${stale.id}'`,
  );
  console.log("Check no unauthorized worker, admin or user cleanup");
  assert.equal((await run()).status, 401);
  assert.equal((await run({ "x-document-cleanup-token": otherToken })).status, 401);
  assert.equal((await fetch(worker, { headers: auth, redirect: "error" })).status, 405);
  assert.equal((await invoke(owner, "cleanup_document_blobs")).error?.context.status, 403);
  assert.ok((await owner.client.rpc("list_pending_document_cleanup", { _limit: 1 })).error);
  const requestId = sql("select private.request_document_cleanup(false)");
  assert.match(requestId, /^\d+$/);
  let status;
  for (let i = 0; i < 30 && !status; i++) {
    await delay(300);
    status = sql(`select status_code from net._http_response where id=${requestId}`);
  }
  assert.equal(status, "401", "Enqueueing a request does not imply worker authorization");
  assert.equal(sql(sizes), "4|0");
  assert.equal(sql("select count(*) from private.seating_background_files"), "3");

  console.log("Run actual pg_cron -> pg_net -> Edge -> Storage on loopback");
  sql(
    `select vault.update_secret(id, '${token}') from vault.secrets where name='wedding_document_cleanup_token'`,
  );
  const prior = Number(sql("select coalesce(max(id),0) from net._http_response"));
  sql(
    `select cron.alter_job(jobid,schedule:='2 seconds',active:=true) from cron.job where jobname='${job}'`,
  );
  let result;
  for (let i = 0; i < 50; i++) {
    await delay(400);
    result = sql(
      `select status_code,content from net._http_response where id>${prior} order by id limit 1`,
    );
    if (result) break;
  }
  sql(`select cron.alter_job(jobid,active:=false) from cron.job where jobname='${job}'`);
  assert.ok(result?.startsWith("200|"), "Scheduled removal must complete with HTTP 200");
  assert.deepEqual(JSON.parse(result.slice(4)), { cleaned: 1, failed: 0, hasMore: false });
  assert.equal(sql(sizes), "3|0");
  assert.equal(sql("select private.request_document_cleanup(false) is null"), "t");
  for (const file of [live, recent, linked])
    assert.equal(
      data(await admin.storage.from("wedding-documents").download(file.path)).size,
      png.length,
    );
  assert.ok((await admin.storage.from("wedding-documents").download(stale.path)).error);
  console.log("Verify event cascade, lost receipt, admin cleanup and user removal");
  await stage(owner, "empty");
  data(await admin.from("events").delete().eq("id", owner.event).select("id").single());
  assert.equal(sql(sizes), "3|4");
  assert.equal(
    data(await admin.rpc("complete_document_cleanup", { _object_path: live.path })),
    false,
  );
  data(await admin.storage.from("wedding-documents").remove([live.path]));
  const confirmed = await run(auth);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), { cleaned: 4, failed: 0, hasMore: false });
  assert.equal(sql(sizes), "0|0");
  operator = await account();
  data(await admin.from("user_roles").insert({ user_id: operator.id, role: "admin" }));
  const other = await account();
  await stage(other, "doc");
  await stage(other, "bg");
  const receipt = data(await invoke(operator, "delete_user", { userId: other.id }));
  assert.deepEqual(receipt, {
    ok: true,
    documentCleanup: { cleaned: 2, failed: 0, hasMore: false },
  });
  ids.delete(other.id);
  assert.deepEqual(data(await invoke(operator, "cleanup_document_blobs")), {
    ok: true,
    documentCleanup: { cleaned: 0, failed: 0, hasMore: false },
  });
  assert.equal(sql(sizes), "0|0");
} finally {
  sql(`select cron.unschedule(jobid) from cron.job where jobname='${job}';
    drop function if exists private.request_document_cleanup(boolean);
    delete from vault.secrets where name='wedding_document_cleanup_token';`);
  if (operator)
    data(await admin.from("user_roles").delete().eq("user_id", operator.id).eq("role", "admin"));
  for (const uid of ids) data(await admin.auth.admin.deleteUser(uid));
  if (sql(sizes) !== "0|0") await run(auth);
  assert.equal(sql(empty), "0");
}
console.log(
  "PASS storage cleanup: scheduling, permissions, retention, retries, both cascades and empty outbox",
);
