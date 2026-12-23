import { newSecureUuid } from "./secure-uuid.ts";
import { normalizeRecipientFirstName } from "./contact-import.ts";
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

type ImportOutcome = "created" | "replayed" | "duplicate" | "expired" | "unavailable";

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
      if (typeof id !== "string" || !id || seen.has(id)) return null;
      seen.add(id);
    } else if (
      row.imported_guest_id !== null ||
      !["duplicate", "expired", "unavailable"].includes(row.outcome)
    )
      return null;
    result.push(row.outcome);
  }
  return result;
}

export function newContactImportRequestId(
  source: Pick<Crypto, "getRandomValues"> | undefined = globalThis.crypto,
): string {
  return newSecureUuid(source);
}
