import assert from "node:assert/strict";
import test from "node:test";
import {
  vendorContracts,
  summarizeDocumentRequirements,
} from "../src/lib/document-requirements.ts";
import { allOverviewRows } from "../src/lib/dashboard-overview.ts";

const eventId = "wedding";
const vendor = (id, status = "booked") => ({ id, event_id: eventId, status });
const doc = (id, vendor_id, state = "ready", category = "contract") => ({
  id,
  event_id: eventId,
  vendor_id,
  state,
  category,
});

test("the library counts each booked vendor once, requiring a ready contract linked to that vendor", () => {
  const rows = [
    vendor("A"),
    vendor("B"),
    vendor("C"),
    vendor("D", "negotiating"),
    vendor("E", "cancelled"),
  ];
  const files = [
    doc("1", "A"),
    doc("2", "A"),
    doc("3", "B", "pending"),
    doc("4", "B", "ready", "quote"),
    doc("5", "C", "deleting"),
    doc("6", null),
    doc("7", "D"),
  ];
  const { booked, missing } = vendorContracts(rows, files);
  assert.deepEqual(booked, rows.slice(0, 3));
  assert.deepEqual(missing, rows.slice(1, 3));
  assert.deepEqual(vendorContracts(rows, [...files, doc("8", "B")]).missing, [rows[2]]);
  const summary = summarizeDocumentRequirements(eventId, booked, [files[0], files[1], files[6]]);
  assert.equal(summary.completeCount, 1);
  assert.equal(summary.missingCount, 2);
  assert.equal(summary.requiredCount, 3);
});

test("changed missing suppliers renew the read key, input ordering and duplicate attachments do not", () => {
  const vendors = Array.from({ length: 1200 }, (_, i) => vendor("v" + i));
  const summary = (rows, docs) => summarizeDocumentRequirements(eventId, rows, docs);
  const { noticeKey } = summary(vendors, [doc("1", "v1")]);
  assert.ok(noticeKey && ("document:missing:" + noticeKey).length <= 256);
  assert.equal(
    summary([...vendors].reverse(), [doc("1", "v1"), doc("2", "v1")]).noticeKey,
    noticeKey,
  );
  assert.notEqual(summary(vendors, [doc("1", "v2")]).noticeKey, noticeKey);
  assert.equal(summary([], []).noticeKey, null);
  assert.deepEqual(summary([vendor("A")], [doc("d", "A")]), {
    requiredCount: 1,
    completeCount: 1,
    missingCount: 0,
    noticeKey: null,
  });
});

test("mis-scoped, duplicated or unfiltered source rows fail rather than producing a count", () => {
  const v = vendor("v");
  const d = doc("d", "v");
  for (const [rows, contracts] of [
    [[{ ...v, event_id: "other" }], [d]],
    [[v], [{ ...d, event_id: "other" }]],
    [[v, v], [d]],
    [[v], [d, d]],
    [[vendor("c", "cancelled")], []],
    [[v], [doc("1", "v", "pending")]],
    [[v], [doc("1", "v", "ready", "invoice")]],
    [[v], [doc("1", null)]],
  ])
    assert.throws(() => summarizeDocumentRequirements(eventId, rows, contracts));
});

test("a document or vendor on a later page contributes, a truncated response cannot claim completion", async () => {
  const paged = async (rows, count = rows.length) =>
    allOverviewRows(async (from) => ({ data: rows.slice(from, from + 1), count, error: null }), 1);
  const vendors = await paged([vendor("X"), vendor("Y")]);
  const files = [doc("1", "X"), doc("2", "Y")];
  assert.equal(summarizeDocumentRequirements(eventId, vendors, await paged(files)).missingCount, 0);
  await assert.rejects(() => paged(files, 3));
  await assert.rejects(() => paged(vendors, 3));
});
