import { newSecureUuid } from "./secure-uuid.ts";
import {
  contactPhoneKey,
  normalizePhone,
  normalizeRecipientFirstName,
  suggestContactFirstName,
  type ContactPreview,
} from "./contact-import.ts";
import type { Database } from "../integrations/supabase/types.ts";

export type ContactRequest =
  Database["public"]["Functions"]["create_workspace_guest_from_contact"]["Args"];

// One press imports the entire selection. Bound each transport payload and
// keep replies below the REST row cap, regardless of the number selected.
export const CONTACT_BATCH_SIZE = 100;

export function contactImportPayload(request: ContactRequest, givenName: string | undefined) {
  return {
    _event_id: request._event_id,
    _request_id: request._request_id,
    _full_name: request._full_name,
    _group_size: request._group_size,
    _phone: request._phone,
    _group_category: request._group_category,
    _side: request._side,
    _first_name: normalizeRecipientFirstName(givenName ?? null),
  };
}

type ImportOutcome =
  | { outcome: "created" | "replayed"; guestId: string }
  | { outcome: "duplicate" | "expired" | "unavailable"; guestId: null };

export function verifiedContactOutcomes(
  data:
    readonly { input_index: number; outcome: string; imported_guest_id: string | null }[] | null,
  count: number,
): ImportOutcome[] | null {
  if (!Array.isArray(data) || count < 1 || data.length !== count) return null;
  const seen = new Set<string>();
  const result: ImportOutcome[] = [];
  for (const row of data) {
    if (!row || row.input_index !== result.length) return null;
    if (row.outcome === "created" || row.outcome === "replayed") {
      const id = row.imported_guest_id;
      if (typeof id !== "string" || !id.trim() || seen.has(id)) return null;
      seen.add(id);
      result.push({ outcome: row.outcome, guestId: id });
    } else {
      if (
        row.imported_guest_id !== null ||
        (row.outcome !== "duplicate" && row.outcome !== "expired" && row.outcome !== "unavailable")
      )
        return null;
      result.push({ outcome: row.outcome, guestId: null });
    }
  }
  return result;
}

// Match both fields again after resuming a device draft. Never replace a deleted group by phone.
export type ImportedContact = { guestId: string; phone: string; existing?: true };

// Existing groups are opt-in draft options, never receipts for a successful import.
// A null match represents a number already shared by several groups in this event.
export function existingCampaignOptions(
  rows: readonly ContactPreview[],
  byPhone: ReadonlyMap<string, { id: string } | null>,
  receipts: readonly ImportedContact[],
) {
  const options = new Map<number, Map<string, ImportedContact>>();
  const savedIds = new Set(receipts.map((receipt) => receipt.guestId));
  const savedPhones = new Set(receipts.map((receipt) => normalizePhone(receipt.phone)));
  rows.forEach((row, index) => {
    // A missing card name blocks creation, but a group already matched by ID
    // and phone supplies its own name. A match with another local card cannot.
    const unnamedMatch = row.status === "missing_name" && row.existingGuestId;
    if (!row.matchedPhone || (row.status !== "existing_guest" && !unnamedMatch)) return;
    // If the server skipped a duplicate on save, only the submitted number
    // is known. Never attach the other numbers from an earlier draft to it.
    const matches = [
      { phone: row.matchedPhone, guestId: row.existingGuestId },
      ...(row.existingGuestId ? (row.additionalMatches ?? []) : []),
    ];
    const available = new Map<string, ImportedContact>();
    for (const match of matches) {
      const phone = normalizePhone(match.phone);
      if (!phone || savedPhones.has(phone)) continue;
      const guest = byPhone.get(phone);
      if (!guest || savedIds.has(guest.id) || (match.guestId && match.guestId !== guest.id))
        continue;
      available.set(phone, { guestId: guest.id, phone, existing: true });
    }
    if (available.size) options.set(index, available);
  });
  return options;
}

// Only the selected, unambiguous card can supply a hint. Keep this map out
// of import receipts, device storage and the shared campaign draft.
export function existingCampaignGreetings(
  rows: readonly ContactPreview[],
  selected: ReadonlyMap<string, ImportedContact>,
  sharedPhones: ReadonlySet<string>,
) {
  const suggestions = new Map<string, { phone_snapshot: string; first_name: string }>();
  for (const row of rows) {
    const id = row.existingGuestId;
    if (row.status !== "existing_guest" || !id || row.normalizedPhones.length !== 1) continue;
    const [phone] = row.normalizedPhones;
    const group = selected.get(id);
    if (
      !group?.existing ||
      group.guestId !== id ||
      group.phone !== phone ||
      row.matchedPhone !== phone ||
      sharedPhones.has(phone)
    )
      continue;
    const name = suggestContactFirstName(row);
    if (name) suggestions.set(id, { phone_snapshot: phone, first_name: name });
  }
  return suggestions;
}

export function matchImportedRecipients(
  imported: readonly ImportedContact[],
  rows: readonly { guest_id: string; guest_phone: string | null }[],
): string[] | null {
  const review = reviewImportedRecipients(imported, rows);
  return review && review.ids.length === imported.length ? review.ids : null;
}

// A partial review is only an offer to the host. The original selection
// remains blocked until the host explicitly opts in to a smaller audience.
export function reviewImportedRecipients(
  imported: readonly ImportedContact[],
  rows: readonly { guest_id: string; guest_phone: string | null }[],
) {
  if (!imported.length) return null;
  const phones = new Map(rows.map((row) => [row.guest_id, row.guest_phone]));
  if (phones.size !== rows.length) return null;
  const counts = new Map<string, number>();
  if (imported.some((recipient) => recipient.existing)) {
    for (const raw of phones.values()) {
      const phone = raw && contactPhoneKey(raw);
      if (phone) counts.set(phone, (counts.get(phone) ?? 0) + 1);
    }
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  let missing = 0;
  let changed = 0;
  for (const { guestId, phone, existing } of imported) {
    // A receipt identifies the original guest. Campaign preflight separately
    // verifies whether that unchanged number can receive a new invitation.
    const destination = contactPhoneKey(phone);
    if (!guestId || !destination || seen.has(guestId)) return null;
    seen.add(guestId);
    if (!phones.has(guestId)) missing++;
    else if (
      contactPhoneKey(phones.get(guestId) ?? "") !== destination ||
      (existing && counts.get(destination) !== 1)
    )
      changed++;
    else ids.push(guestId);
  }
  return { ids, missing, changed };
}

export function newContactImportRequestId(
  source: Pick<Crypto, "getRandomValues"> | undefined = globalThis.crypto,
): string {
  return newSecureUuid(source);
}
