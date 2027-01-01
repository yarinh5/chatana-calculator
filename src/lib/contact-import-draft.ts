import {
  contactPhoneKey,
  normalizeRecipientFirstName,
  sharedContactPhones,
  type ContactDecision,
  type ContactPreview,
} from "./contact-import.ts";
import type { GuestSide } from "./guest-domain.ts";
import type { ImportedContact } from "./contact-import-request.ts";
import { newSecureUuid } from "./secure-uuid.ts";
import type { Database } from "../integrations/supabase/types.ts";

type ContactRequest =
  Database["public"]["Functions"]["create_workspace_guest_from_contact"]["Args"];

export type ContactDraftScope = { userId: string; eventId: string };
export type ContactDraftRow = {
  fullName: string;
  phones: string[];
  sharedPhoneIndexes?: number[];
  givenName?: string;
  decision?: ContactDecision;
  selectedPhone?: string;
  preferredPhoneIndex?: number;
  groupSize?: string;
  categoryId?: string;
  side?: GuestSide;
  request?: ContactRequest;
};
export type ContactDraftRecord = ContactDraftScope & {
  key: string;
  schemaVersion: 1;
  /** Absent on device drafts saved before cross-tab checks were introduced. */
  revision?: string;
  createdAt: number;
  expiresAt: number;
  rows: ContactDraftRow[];
  /** Verified batches of an unfinished import. Never persist source indexes or names here. */
  receipts?: ImportedContact[];
};

const DRAFT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DATABASE_NAME = "wb-contact-import-drafts";
const STORE_NAME = "drafts";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const phonePattern = /^\+[1-9]\d{6,14}$/;
const decisions = new Set<ContactDecision>(["invite", "decline", "maybe", "skip"]);
const sides = new Set<GuestSide>(["חתן", "כלה", "משותף"]);

export function contactDraftKey({ userId, eventId }: ContactDraftScope): string {
  return `${userId}:${eventId}`;
}

/** A frozen RPC payload may only be retried while its selected category still matches. */
export function frozenContactCategoryIsCurrent(
  categoryId: string | undefined,
  categoryName: string | undefined,
  categoriesAvailable: boolean,
  categories: readonly { id: string; name: string }[],
): boolean {
  if (!categoryId && !categoryName) return true;
  if (!categoriesAvailable || !categoryId || !categoryName) return false;
  return categories.some(
    (category) => category.id === categoryId && category.name === categoryName,
  );
}

/** Keep editable rows separate from the destinations needed to finish a split import. */
export function makeContactDraft(
  input: ContactDraftScope & {
    now: number;
    createdAt?: number;
    rows: readonly ContactPreview[];
    choices: Readonly<Record<number, ContactDecision>>;
    phones: Readonly<Record<number, string>>;
    groupSizes: Readonly<Record<number, string>>;
    categoryIds: Readonly<Record<number, string>>;
    sides: Readonly<Record<number, GuestSide>>;
    requests: ReadonlyMap<number, ContactRequest>;
    saved: ReadonlySet<number>;
    receipts?: readonly ImportedContact[];
  },
): ContactDraftRecord {
  const rows: ContactDraftRow[] = [];
  // Preserve the need for individual review without keeping the other contact's details.
  const shared = sharedContactPhones(input.rows);
  input.rows.forEach((row, index) => {
    // Keep a previously opted-in phone that now needs correction. Fresh invalid
    // input has no canonical slots and must stay out of device storage.
    const needsCorrection = row.status === "invalid_phone" && row.normalizedPhones.length > 0;
    if (
      (row.status !== "ready" && !needsCorrection && !input.requests.has(index)) ||
      input.saved.has(index)
    )
      return;
    // Only a missing first-name field allows a display-name guess after resume.
    const givenName =
      row.givenName === undefined ? undefined : (normalizeRecipientFirstName(row.givenName) ?? "");
    const sharedPhoneIndexes = row.normalizedPhones.flatMap((phone, i) =>
      shared.has(phone) ? [i] : [],
    );
    const preferredPhoneIndex = row.preferredPhone
      ? row.normalizedPhones.indexOf(row.preferredPhone)
      : -1;
    const selectedPhone =
      input.phones[index] ??
      (row.selectedPhone !== row.normalizedPhones[0] ? row.selectedPhone : null);
    rows.push({
      fullName: row.fullName,
      phones: [...row.normalizedPhones],
      ...(sharedPhoneIndexes.length ? { sharedPhoneIndexes } : {}),
      ...(givenName === undefined ? {} : { givenName }),
      ...(input.choices[index] ? { decision: input.choices[index] } : {}),
      ...(selectedPhone ? { selectedPhone } : {}),
      ...(preferredPhoneIndex >= 0 ? { preferredPhoneIndex } : {}),
      ...(input.groupSizes[index] !== undefined ? { groupSize: input.groupSizes[index] } : {}),
      ...(input.categoryIds[index] ? { categoryId: input.categoryIds[index] } : {}),
      ...(input.sides[index] ? { side: input.sides[index] } : {}),
      ...(input.requests.get(index) ? { request: { ...input.requests.get(index)! } } : {}),
    });
  });
  const createdAt = input.createdAt ?? input.now;
  return {
    key: contactDraftKey(input),
    schemaVersion: 1,
    userId: input.userId,
    eventId: input.eventId,
    createdAt,
    expiresAt: createdAt + DRAFT_LIFETIME_MS,
    rows,
    ...(input.receipts?.length && rows.some((row) => row.decision === "invite")
      ? { receipts: input.receipts.map(({ guestId, phone }) => ({ guestId, phone })) }
      : {}),
  };
}

/** Reject a stale, cross-account, or malformed browser record before showing it. */
export function readContactDraft(
  candidate: unknown,
  scope: ContactDraftScope,
  now = Date.now(),
): ContactDraftRecord | null {
  if (!candidate || typeof candidate !== "object") return null;
  const draft = candidate as Partial<ContactDraftRecord>;
  if (
    draft.schemaVersion !== 1 ||
    (draft.revision !== undefined &&
      (typeof draft.revision !== "string" || !uuidPattern.test(draft.revision))) ||
    draft.key !== contactDraftKey(scope) ||
    draft.userId !== scope.userId ||
    draft.eventId !== scope.eventId ||
    !Number.isFinite(draft.createdAt) ||
    !Number.isFinite(draft.expiresAt) ||
    draft.expiresAt !== draft.createdAt! + DRAFT_LIFETIME_MS ||
    draft.expiresAt <= now ||
    !Array.isArray(draft.rows)
  )
    return null;
  for (const row of draft.rows) {
    if (
      !row ||
      typeof row.fullName !== "string" ||
      !row.fullName.trim() ||
      (row.givenName !== undefined &&
        row.givenName !== "" &&
        (typeof row.givenName !== "string" ||
          normalizeRecipientFirstName(row.givenName) !== row.givenName)) ||
      !Array.isArray(row.phones) ||
      !row.phones.length ||
      !row.phones.every((phone) => typeof phone === "string" && phonePattern.test(phone)) ||
      (row.sharedPhoneIndexes !== undefined &&
        (!Array.isArray(row.sharedPhoneIndexes) ||
          !row.sharedPhoneIndexes.every(
            (i, position, list) =>
              Number.isSafeInteger(i) &&
              i >= 0 &&
              i < row.phones.length &&
              (position === 0 || i > list[position - 1]),
          ))) ||
      (row.decision !== undefined && !decisions.has(row.decision)) ||
      (row.selectedPhone !== undefined && !row.phones.includes(row.selectedPhone)) ||
      (row.preferredPhoneIndex !== undefined &&
        (!Number.isSafeInteger(row.preferredPhoneIndex) ||
          row.preferredPhoneIndex < 0 ||
          row.preferredPhoneIndex >= row.phones.length)) ||
      // A number field can be empty or between edits. Import still requires a positive integer.
      (row.groupSize !== undefined &&
        (typeof row.groupSize !== "string" ||
          (row.groupSize !== "" && !/^-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(row.groupSize)))) ||
      (row.categoryId !== undefined && typeof row.categoryId !== "string") ||
      (row.side !== undefined && !sides.has(row.side))
    )
      return null;
    if (row.request) {
      const request = row.request;
      if (
        request._event_id !== scope.eventId ||
        !uuidPattern.test(request._request_id) ||
        request._full_name !== row.fullName.trim() ||
        typeof request._phone !== "string" ||
        !row.phones.includes(request._phone) ||
        typeof request._group_size !== "number" ||
        !Number.isSafeInteger(request._group_size) ||
        request._group_size < 1 ||
        (request._group_category != null && typeof request._group_category !== "string") ||
        !sides.has(request._side as GuestSide) ||
        row.decision !== "invite"
      )
        return null;
    }
  }
  if (draft.receipts !== undefined) {
    if (!Array.isArray(draft.receipts) || !draft.rows.some((row) => row.decision === "invite"))
      return null;
    const seen = new Set<string>();
    for (const receipt of draft.receipts) {
      if (
        !receipt ||
        Object.keys(receipt).length !== 2 ||
        typeof receipt.guestId !== "string" ||
        !uuidPattern.test(receipt.guestId) ||
        seen.has(receipt.guestId.toLowerCase()) ||
        typeof receipt.phone !== "string" ||
        contactPhoneKey(receipt.phone) !== receipt.phone
      )
        return null;
      seen.add(receipt.guestId.toLowerCase());
    }
  }
  return draft as ContactDraftRecord;
}

export function shouldPurgeContactDraft(candidate: unknown, now = Date.now()): boolean {
  if (!candidate || typeof candidate !== "object") return true;
  const record = candidate as Partial<ContactDraftRecord>;
  if (typeof record.userId !== "string" || typeof record.eventId !== "string") return true;
  return (
    readContactDraft(candidate, { userId: record.userId, eventId: record.eventId }, now) === null
  );
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("LOCAL_DRAFT_STORAGE_UNAVAILABLE"));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("LOCAL_DRAFT_STORAGE_UNAVAILABLE"));
    request.onblocked = () => reject(new Error("LOCAL_DRAFT_STORAGE_UNAVAILABLE"));
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, finish: (result: T) => void) => void,
): Promise<T> {
  const database = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    let result: T;
    const transaction = database.transaction(STORE_NAME, mode);
    transaction.oncomplete = () => {
      database.close();
      resolve(result);
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error);
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error);
    };
    try {
      run(transaction.objectStore(STORE_NAME), (value) => {
        result = value;
      });
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

export class ContactDraftConflict extends Error {
  readonly latest: ContactDraftRecord | null;
  constructor(latest: ContactDraftRecord | null) {
    super("LOCAL_DRAFT_CONFLICT");
    this.latest = latest;
  }
}

export function sameContactDraft(
  current: ContactDraftRecord | null,
  expected: ContactDraftRecord | null,
) {
  if (!current || !expected) return current === expected;
  if (current.key !== expected.key) return false;
  if (current.revision || expected.revision) return current.revision === expected.revision;
  // A legacy record has no revision. Compare the complete snapshot, not the creation time.
  return JSON.stringify(current) === JSON.stringify(expected);
}

// The browser serializes readwrite transactions on this store across tabs. A separate
// load before writing would let another tab remove or replace the draft in between.
async function changeContactDraft(
  scope: ContactDraftScope,
  expected: ContactDraftRecord | null,
  next: ContactDraftRecord | null,
) {
  const key = contactDraftKey(scope);
  if (next && next.key !== key) throw new Error("LOCAL_DRAFT_SCOPE_MISMATCH");
  const conflict = await transact<ContactDraftConflict | null>("readwrite", (store, finish) => {
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result ?? null;
      if (!sameContactDraft(current, expected)) {
        finish(new ContactDraftConflict(readContactDraft(current, scope)));
        return;
      }
      if (next !== expected) {
        if (next) store.put(next);
        else store.delete(key);
      }
      finish(null);
    };
  });
  if (conflict) throw conflict;
}

export async function saveContactDraft(
  draft: ContactDraftRecord,
  expected: ContactDraftRecord | null = draft.revision ? draft : null,
  replace = false,
): Promise<ContactDraftRecord> {
  // Opening or closing an unchanged draft still verifies that it exists, but must
  // not invalidate other readers. Explicit replacement always starts a new revision.
  const unchanged =
    !replace &&
    expected !== draft &&
    expected &&
    JSON.stringify({ ...expected, revision: undefined }) ===
      JSON.stringify({ ...draft, revision: undefined });
  const next = unchanged ? expected : { ...draft, revision: newSecureUuid() };
  await changeContactDraft(draft, expected, next);
  return next;
}

export async function loadContactDraft(
  scope: ContactDraftScope,
): Promise<ContactDraftRecord | null> {
  await purgeExpiredContactDrafts();
  const candidate = await transact<unknown>("readonly", (store, finish) => {
    const request = store.get(contactDraftKey(scope));
    request.onsuccess = () => finish(request.result);
  });
  return readContactDraft(candidate, scope);
}

export async function deleteContactDraft(
  scope: ContactDraftScope,
  expected: ContactDraftRecord | null,
): Promise<void> {
  await changeContactDraft(scope, expected, null);
}

export async function clearAllContactDrafts(): Promise<void> {
  await transact<void>("readwrite", (store) => {
    store.clear();
  });
}

export async function purgeExpiredContactDrafts(now = Date.now()): Promise<void> {
  await transact<void>("readwrite", (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (shouldPurgeContactDraft(cursor.value, now)) cursor.delete();
      cursor.continue();
    };
  });
}
