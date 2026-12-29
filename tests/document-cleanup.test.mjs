import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanDocumentBlobs } from "../supabase/functions/_shared/document-cleanup.ts";

test("a lost response or missing upload needs DB confirmation before acknowledgment", async () => {
  const keys = ["lost", "missing", "present", "unknown", "after"];
  const recorded = [];
  const confirmed = [];
  const removed = [];
  const result = await cleanDocumentBlobs({
    storage: {
      from(bucket) {
        assert.equal(bucket, "wedding-documents");
        return {
          async remove([key]) {
            removed.push(key);
            if (key === "lost") throw Error("connection dropped");
            if (key === "missing") return { error: { status: 404 } };
            return { error: null };
          },
        };
      },
    },
    async rpc(name, params) {
      if (name === "list_pending_document_cleanup")
        return { data: keys.map((object_path) => ({ object_path })) };
      const key = params._object_path;
      if (name === "complete_document_cleanup") {
        confirmed.push(key);
        if (key === "unknown") return { data: true, error: { message: "no receipt" } };
        return { data: key !== "present" };
      }
      assert.equal(name, "record_document_cleanup_failure");
      recorded.push(key);
      throw Error("accounting unavailable");
    },
  });
  assert.deepEqual(removed, keys);
  assert.deepEqual(confirmed.sort(), keys.slice().sort());
  assert.deepEqual(recorded.sort(), ["present", "unknown"]);
  assert.deepEqual(result, { cleaned: 3, failed: 2, hasMore: true });
});

test("a full page reserves a lookahead job without running another retention sweep", async () => {
  const removed = [];
  const confirmed = [];
  let polls = 0;
  const result = await cleanDocumentBlobs({
    storage: { from: () => ({ remove: async ([path]) => removed.push(path) }) },
    async rpc(name, params) {
      if (name === "list_pending_document_cleanup") {
        polls++;
        return {
          data: Array.from({ length: Math.min(params._limit, 100) }, (_, i) => ({
            object_path: String(i),
          })),
        };
      }
      if (name === "complete_document_cleanup") {
        confirmed.push(params._object_path);
        return { data: true };
      }
      throw Error("unexpected RPC");
    },
  });
  assert.equal(polls, 1);
  assert.equal(new Set(removed).size, 99);
  assert.deepEqual(confirmed, removed);
  assert.deepEqual(result, { cleaned: 99, failed: 0, hasMore: true });
});

test("missing or failed job lists cannot be reported as successful cleanup", async () => {
  for (const response of [{ data: null }, { data: [], error: { message: "private/path" } }]) {
    await assert.rejects(
      cleanDocumentBlobs({ rpc: async () => response }),
      /^Error: Document cleanup unavailable$/,
    );
  }
});
