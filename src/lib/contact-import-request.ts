import { newSecureUuid } from "./secure-uuid.ts";
import { normalizePhone, normalizeRecipientFirstName } from "./contact-import.ts";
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
export type ImportedContact = { guestId: string; phone: string };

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
  const seen = new Set<string>();
  const ids: string[] = [];
  let missing = 0;
  let changed = 0;
  for (const { guestId, phone } of imported) {
    const destination = normalizePhone(phone);
    if (!guestId || !destination || seen.has(guestId)) return null;
    seen.add(guestId);
    if (!phones.has(guestId)) missing++;
    else if (normalizePhone(phones.get(guestId) ?? "") !== destination) changed++;
    else ids.push(guestId);
  }
  return { ids, missing, changed };
}

export function newContactImportRequestId(
  source: Pick<Crypto, "getRandomValues"> | undefined = globalThis.crypto,
): string {
  return newSecureUuid(source);
}
