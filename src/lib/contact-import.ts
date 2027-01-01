import { SIDES, type GuestSide } from "./guest-domain.ts";

export type RawContact = {
  fullName: string;
  phones: string[];
  /** Unique preferred destination on a multi-number vCard, never a decision to invite. */
  preferredPhone?: string;
  /** Structured or reviewed. Empty suppresses first-name guesses, including surname-only cards. */
  givenName?: string;
  photo?: Blob;
};

export type PickedContact = {
  name?: readonly string[];
  tel?: readonly string[];
  icon?: readonly Blob[];
};

function contactName(value = "") {
  // Direction controls can wrap a real name or be the entire value shared by a picker.
  return value.replace(/\p{Bidi_Control}/gu, "").trim();
}

export function normalizeRecipientFirstName(value: string | null): string | null {
  const name = value?.trim().replace(/\s+/gu, " ").normalize("NFC") ?? "";
  if (!name || name.length > 40) return null;
  // A geresh can end a Hebrew word (ג׳ורג׳ לוי). Preserve its spelling in the message.
  const check = name.replace(/([א-ת])['׳’](?=$|[ \-־])/gu, "$1");
  return /^\p{L}[\p{L}\p{M}]*(?:[ '׳’\-־]\p{L}[\p{L}\p{M}]*)*$/u.test(check) ? name : null;
}

/** Keep only the fields the person explicitly shared through Contact Picker. */
export function fromPickedContacts(
  contacts: readonly PickedContact[],
  { includePhotos = false } = {},
): RawContact[] {
  return contacts.map((contact) => {
    const photo =
      includePhotos &&
      contact.icon?.find(
        (icon) =>
          typeof Blob !== "undefined" &&
          icon instanceof Blob &&
          icon.size > 0 &&
          icon.type.startsWith("image/") &&
          icon.type !== "image/svg+xml",
      );
    return {
      fullName: contact.name?.map(contactName).find(Boolean) ?? "",
      phones: (contact.tel ?? []).map((phone) => phone.trim()).filter(Boolean),
      ...(photo ? { photo } : {}),
    };
  });
}

export type ContactPreviewStatus =
  | "ready"
  | "duplicate_import"
  | "existing_guest"
  | "import_unavailable"
  | "missing_name"
  | "missing_phone"
  | "invalid_phone";

export type ContactPreview = RawContact & {
  normalizedPhones: string[];
  selectedPhone: string | null;
  status: ContactPreviewStatus;
  existingGuestId?: string;
  /** For display on a blocked row, independent of the user's chosen destination. */
  matchedPhone?: string;
  /** Other event matches captured at import, never inferred from a later refresh. */
  additionalMatches?: { phone: string; guestId: string }[];
  /** Positions in normalizedPhones that were shared before draft compaction. */
  sharedPhoneIndexes?: number[];
};

/** A local hint for the optional review. Never use this as a saved identity without approval. */
export function contactGreetingSuggestion(row: ContactPreview): string {
  if (row.status !== "ready") return "";
  return suggestContactFirstName(row);
}

/** Call only after checking eligibility for the particular contact review. */
export function suggestContactFirstName(row: ContactPreview): string {
  if (row.givenName !== undefined) return normalizeRecipientFirstName(row.givenName) ?? "";
  if (row.normalizedPhones.length !== 1) return "";
  const name = normalizeRecipientFirstName(row.fullName);
  if (!name) return "";
  const parts = name.split(" ");
  if (
    parts.length > 2 ||
    parts.some((word) => /^(משפחת|משפחה|משפחות|מר|גברת|הרב|family|mr|mrs|ms|dr|and)$/iu.test(word))
  )
    return "";
  return parts[0];
}

export type ContactDecision = "invite" | "decline" | "maybe" | "skip";
export type ContactDecisionHistoryEntry =
  { index: number; previous: ContactDecision | undefined } | { invited: readonly number[] };

export type ContactReviewFilter = "all" | "undecided" | "blocked" | ContactDecision;

function searchText(value: string) {
  return value.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function startsWithFamilyName(fullName: string, familyName: string) {
  if (!familyName) return false;
  // Exports can put the family name first. Never offer it as a given name.
  const display = searchText(fullName);
  const family = searchText(familyName);
  return display === family || display.startsWith(family + " ");
}

/** Match imported numbers and saved RSVP destinations with the same phone conventions. */
export function contactSearch(query: string) {
  const text = searchText(query);
  const digits = compactPhoneInput(text)?.replace(/^\+/, "").replace(/^00/, "") ?? "";
  return (fullName: string, phones: readonly string[], firstName?: string | null) => {
    if (
      !text ||
      searchText(fullName).includes(text) ||
      (firstName && searchText(firstName).includes(text))
    )
      return true;
    if (!digits) return false;
    return phones.some((phone) => {
      const normalized = normalizePhone(phone) ?? "";
      const domestic = normalized.startsWith("+972") ? "0" + normalized.slice(4) : "";
      return (
        phone.replace(/\D/g, "").includes(digits) ||
        normalized.includes(digits) ||
        domestic.includes(digits)
      );
    });
  };
}

/** Account for all source rows, including blocked aliases omitted from an opted-in draft. */
export function sharedContactPhones(rows: readonly ContactPreview[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const row of rows) {
    for (const i of row.sharedPhoneIndexes ?? []) shared.add(row.normalizedPhones[i]);
    for (const phone of row.normalizedPhones) {
      if (seen.has(phone)) shared.add(phone);
      seen.add(phone);
    }
  }
  return shared;
}

type ContactSeparation = { previous: number; keep: string; alternatives: string[] };

/** A local duplicate can affect at most one editable record. Check all its
 * numbers, including ones hidden by search or already reserved by the server. */
export function contactDuplicateOptions(
  rows: readonly ContactPreview[],
  existing: ReadonlyMap<string, unknown>,
  saved: ReadonlySet<number>,
  pending: ReadonlySet<number>,
  choices: Readonly<Record<number, ContactDecision>>,
  phones: Readonly<Record<number, string>>,
) {
  const owner = new Map<string, number>();
  const reserved = new Set<string>();
  rows.forEach((row, index) => {
    if (
      saved.has(index) ||
      pending.has(index) ||
      row.existingGuestId ||
      row.status === "existing_guest" ||
      row.status === "import_unavailable"
    ) {
      for (const phone of row.normalizedPhones) reserved.add(phone);
    } else if (row.status === "ready") {
      for (const phone of row.normalizedPhones) owner.set(phone, index);
    }
  });
  const unavailable = (phone: string) => existing.has(phone) || reserved.has(phone);
  const replacements = new Map<number, { previous: number | null; phone: string }>();
  const separations = new Map<number, ContactSeparation>();
  rows.forEach((row, index) => {
    if (row.status !== "duplicate_import" || !row.matchedPhone) return;
    if (row.normalizedPhones.some(unavailable)) return;
    // Earlier choices may have changed which number overlaps, or released
    // a second number altogether. Never remove two records with one action.
    const shared = row.normalizedPhones.filter((phone) => owner.has(phone));
    const previous = owner.get(shared[0]);
    if (previous === undefined) {
      replacements.set(index, { previous: null, phone: row.matchedPhone });
      return;
    }
    if (
      shared.some((phone) => owner.get(phone) !== previous) ||
      rows[previous].normalizedPhones.some(unavailable)
    )
      return;
    const selected = phones[previous] ?? rows[previous].selectedPhone;
    const phone = selected && shared.includes(selected) ? selected : shared[0];
    if (choices[previous] === "invite") {
      // A family landline need not replace an invitation on a personal mobile.
      // Never suggest two copies of the same contact or change the first choice.
      if (selected && searchText(rows[previous].fullName) !== searchText(row.fullName)) {
        const alternatives = row.normalizedPhones.filter((number) => number !== selected);
        if (alternatives.length) separations.set(index, { previous, keep: selected, alternatives });
      }
      if (selected !== phone) return;
    }
    replacements.set(index, { previous, phone });
  });
  return { replacements, separations };
}

/** Limit the two local records to the confirmed destinations. Keeping the
 * overlap would classify the second as a duplicate again on draft restore. */
export function separateContactNumbers(
  rows: readonly ContactPreview[],
  phones: Readonly<Record<number, string>>,
  index: number,
  { previous, keep, alternatives }: ContactSeparation,
  number: string,
) {
  if (number === keep || !alternatives.includes(number)) return null;
  const shared = sharedContactPhones(rows);
  const next = [...rows];
  for (const [i, phone] of [
    [previous, keep],
    [index, number],
  ] as const) {
    const row = rows[i];
    if (!row.normalizedPhones.includes(phone)) return null;
    const changed = phone !== (phones[i] ?? row.selectedPhone);
    next[i] = {
      ...row,
      status: "ready",
      phones: [phone],
      normalizedPhones: [phone],
      selectedPhone: phone,
      preferredPhone: undefined,
      matchedPhone: undefined,
      sharedPhoneIndexes: shared.has(phone) ? [0] : undefined,
      givenName: changed ? "" : row.givenName,
    };
  }
  return { rows: next, phones: { ...phones, [previous]: keep, [index]: number } };
}

/** Switch the active identity, never its invitation decision or undo history. */
export function switchContactForPhone(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  history: readonly ContactDecisionHistoryEntry[],
  phones: Readonly<Record<number, string>>,
  index: number,
  { previous, phone }: { previous: number | null; phone: string },
) {
  const next = [...rows];
  if (previous !== null)
    next[previous] = { ...rows[previous], status: "duplicate_import", matchedPhone: phone };
  const chosen = rows[index];
  next[index] = { ...chosen, status: "ready", matchedPhone: undefined };
  if (chosen.givenName && (phones[index] ?? chosen.selectedPhone) !== phone)
    next[index].givenName = "";
  const decisions = { ...choices };
  if (previous !== null) delete decisions[previous];
  delete decisions[index];
  const unaffected = (i: number) => i !== previous && i !== index;
  const remaining: ContactDecisionHistoryEntry[] = [];
  for (const entry of history) {
    if ("invited" in entry) {
      const invited = entry.invited.filter(unaffected);
      if (invited.length) remaining.push({ invited });
    } else if (unaffected(entry.index)) remaining.push(entry);
  }
  return {
    rows: next,
    choices: decisions,
    history: remaining,
    phones: { ...phones, [index]: phone },
  };
}

/** Keep original indexes so filtering cannot change the destination of a saved or pending edit. */
export function reviewContactSelection(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  locked: ReadonlySet<number>,
  search: string,
  filter: ContactReviewFilter,
  shared: ReadonlySet<string> = sharedContactPhones(rows),
  startIndex = 0,
  selectedPhones: Readonly<Record<number, string>> = {},
) {
  const matches: number[] = [];
  const eligible: number[] = [];
  const phoneMismatches = new Set<number>();
  const include = contactSearch(search);
  rows.forEach((row, index) => {
    // Scope the visible rows only. Shared numbers still span the whole draft.
    if (index < startIndex) return;
    const ready = row.status === "ready";
    const undecided = ready && !choices[index] && !locked.has(index);
    const status = ready ? (choices[index] ?? (undecided ? "undecided" : null)) : "blocked";
    if (filter !== "all" && filter !== status) return;
    if (!include(row.fullName, row.phones)) return;
    matches.push(index);
    // A search can match a valid alternative without changing the destination.
    const selected = selectedPhones[index] ?? row.selectedPhone;
    if (
      ready &&
      row.normalizedPhones.length > 1 &&
      selected &&
      include("", row.normalizedPhones) &&
      !include("", [selected])
    ) {
      phoneMismatches.add(index);
      return;
    }
    // A picker or file can supply an invalid line alongside a usable number.
    // Keep the card searchable, but never bulk select a different destination.
    if (
      row.normalizedPhones.length > 0 &&
      row.phones.length > row.normalizedPhones.length &&
      include("", row.phones) &&
      !include(
        "",
        row.phones.filter((phone) => normalizePhone(phone)),
      )
    ) {
      phoneMismatches.add(index);
      return;
    }
    if (undecided && row.normalizedPhones.length === 1 && !shared.has(row.normalizedPhones[0]))
      eligible.push(index);
  });
  return { matches, eligible, phoneMismatches };
}

export function inviteContactSelection(
  choices: Readonly<Record<number, ContactDecision>>,
  history: readonly ContactDecisionHistoryEntry[],
  eligible: readonly number[],
) {
  const next = { ...choices };
  const invited: number[] = [];
  for (const index of eligible) {
    if (next[index]) continue;
    next[index] = "invite";
    invited.push(index);
  }
  return { choices: next, history: invited.length ? [...history, { invited }] : [...history] };
}

export function lastUndoableContactDecision(
  history: readonly ContactDecisionHistoryEntry[],
  locked: ReadonlySet<number>,
) {
  for (let position = history.length - 1; position >= 0; position--) {
    const entry = history[position];
    if ("invited" in entry ? entry.invited.some((i) => !locked.has(i)) : !locked.has(entry.index))
      return position;
  }
  return -1;
}

export function getContactReviewWindow(total: number, requestedPage: number, pageSize: number) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(0, Math.trunc(requestedPage)), pages - 1);
  const start = page * pageSize;
  return { page, pages, start, end: Math.min(total, start + pageSize) };
}

export function rewindContactDecision(
  choices: Readonly<Record<number, ContactDecision>>,
  history: readonly ContactDecisionHistoryEntry[],
  locked: ReadonlySet<number>,
): { choices: Record<number, ContactDecision>; history: ContactDecisionHistoryEntry[] } | null {
  const position = lastUndoableContactDecision(history, locked);
  if (position < 0) return null;
  const previousChoice = history[position];
  const nextChoices = { ...choices };
  if ("invited" in previousChoice) {
    for (const index of previousChoice.invited) {
      if (!locked.has(index)) delete nextChoices[index];
    }
  } else if (previousChoice.previous) nextChoices[previousChoice.index] = previousChoice.previous;
  else delete nextChoices[previousChoice.index];
  return {
    choices: nextChoices,
    history: history.filter((_, index) => index !== position),
  };
}

/** Touch gestures stay horizontal so native vertical scrolling remains available. */
export function classifyContactSwipe(
  dx: number,
  dy: number,
  pointerType: string,
): ContactDecision | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.abs(dx) >= 70 && Math.abs(dx) >= Math.abs(dy) * 1.2)
    return dx > 0 ? "invite" : "decline";
  if (pointerType === "mouse" && Math.abs(dy) >= 70 && Math.abs(dy) >= Math.abs(dx) * 1.2)
    return dy < 0 ? "maybe" : "skip";
  return null;
}

export type ContactSwipeSummary = {
  eligible: number;
  decided: number;
  undecided: number;
  percent: number;
  invited: number;
  declined: number;
  maybe: number;
  skipped: number;
  blocked: number;
  saved: number;
};

export function summarizeContactDecisions(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  saved: ReadonlySet<number>,
): ContactSwipeSummary {
  const summary: ContactSwipeSummary = {
    eligible: 0,
    decided: 0,
    undecided: 0,
    percent: 0,
    invited: 0,
    declined: 0,
    maybe: 0,
    skipped: 0,
    blocked: 0,
    saved: 0,
  };
  rows.forEach((row, index) => {
    if (row.status !== "ready") {
      summary.blocked += 1;
      return;
    }
    summary.eligible += 1;
    const choice = choices[index];
    if (choice) {
      summary.decided += 1;
      if (choice === "invite") summary.invited += 1;
      else if (choice === "decline") summary.declined += 1;
      else if (choice === "maybe") summary.maybe += 1;
      else summary.skipped += 1;
    }
    if (saved.has(index)) summary.saved += 1;
  });
  summary.undecided = summary.eligible - summary.decided;
  summary.percent = summary.eligible ? (summary.decided / summary.eligible) * 100 : 0;
  return summary;
}

/** Save only eligible invite decisions that have not already been persisted. */
export function getPendingInvitedContactIndexes(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  saved: ReadonlySet<number>,
  uncertain: ReadonlySet<number> = new Set(),
): number[] {
  return rows.flatMap((row, index) =>
    row.status === "ready" &&
    choices[index] === "invite" &&
    !saved.has(index) &&
    !uncertain.has(index)
      ? [index]
      : [],
  );
}

export type InvitedCategorySummary = {
  categoryId: string | null;
  name: string;
  count: number;
  saved: number;
  uncertain: number;
  pending: number;
};

export function summarizeInvitedByCategory(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  categoryIds: Readonly<Record<number, string>>,
  categories: readonly { id: string; name: string }[],
  saved: ReadonlySet<number>,
  uncertain: ReadonlySet<number> = new Set(),
): InvitedCategorySummary[] {
  const summary = new Map<string, InvitedCategorySummary>();
  for (const category of categories) {
    summary.set(category.id, {
      categoryId: category.id,
      name: category.name,
      count: 0,
      saved: 0,
      uncertain: 0,
      pending: 0,
    });
  }
  const unassigned: InvitedCategorySummary = {
    categoryId: null,
    name: "ללא קטגוריה",
    count: 0,
    saved: 0,
    uncertain: 0,
    pending: 0,
  };
  rows.forEach((row, index) => {
    if (row.status !== "ready" || choices[index] !== "invite") return;
    const category = summary.get(categoryIds[index]) ?? unassigned;
    category.count += 1;
    if (saved.has(index)) category.saved += 1;
    else if (uncertain.has(index)) category.uncertain += 1;
    else category.pending += 1;
  });
  return [...summary.values(), unassigned].filter((category) => category.count > 0);
}

export function assignCategoryToPendingInvites(
  rows: readonly ContactPreview[],
  choices: Readonly<Record<number, ContactDecision>>,
  currentAssignments: Readonly<Record<number, string>>,
  saved: ReadonlySet<number>,
  categoryId: string | null,
  availableCategoryIds: ReadonlySet<string>,
): { assignments: Record<number, string>; count: number } {
  if (categoryId !== null && !availableCategoryIds.has(categoryId))
    throw new Error("Unknown draft category");
  const assignments = { ...currentAssignments };
  let count = 0;
  rows.forEach((row, index) => {
    if (row.status !== "ready" || choices[index] !== "invite" || saved.has(index)) return;
    if (categoryId === null) delete assignments[index];
    else assignments[index] = categoryId;
    count += 1;
  });
  return { assignments, count };
}

export function buildInvitedContactDraft(
  row: ContactPreview,
  phone: string | null,
  groupSize: number,
  categoryName: string | null,
  side: GuestSide = "משותף",
) {
  const fullName = contactName(row.fullName);
  if (row.status !== "ready" || !fullName) throw new Error("Contact is not eligible");
  if (!phone || !row.normalizedPhones.includes(phone) || normalizePhone(phone) !== phone)
    throw new Error("Phone was not selected");
  if (!Number.isSafeInteger(groupSize) || groupSize < 1) throw new Error("Invalid group size");
  if (!SIDES.includes(side)) throw new Error("Invalid guest side");
  return {
    full_name: fullName,
    phone,
    group_size: groupSize,
    group_category: categoryName?.trim() || null,
    side,
  };
}

export function normalizeDraftCategoryName(
  input: string,
  existingNames: readonly string[],
  previousName?: string,
): string | null {
  const name = input.trim().replace(/\s+/g, " ");
  if (!name || name.length > 60) return null;
  const canonical = name.toLocaleLowerCase("he");
  if (
    existingNames.some(
      (existing) =>
        existing.toLocaleLowerCase("he") === canonical &&
        existing.toLocaleLowerCase("he") !== previousName?.toLocaleLowerCase("he"),
    )
  )
    return null;
  return name;
}

type ExistingGuestPhone = { id: string; phone: string | null | undefined };

/** Allow partial phone searches without treating digits inside names as a number. */
export function compactPhoneInput(input: string): string | null {
  // Match private.contact_phone_key for Hebrew punctuation, non-breaking
  // hyphens and bidi isolates. Keep extensions and extra numbers invalid.
  const compact = input.replace(
    /[\s\u05be\u061c\u200e\u200f\u2010-\u2013\u202a-\u202e\u2066-\u2069().-]/g,
    "",
  );
  return /^\+?\d+$/.test(compact) ? compact : null;
}

/** Stable key for comparing stored import receipts, including older device drafts. */
export function contactPhoneKey(input: string): string | null {
  const compact = compactPhoneInput(input);
  if (!compact) return null;

  let international = compact;
  if (international.startsWith("00")) international = `+${international.slice(2)}`;
  else if (international.startsWith("972")) international = `+${international}`;
  else if (international.startsWith("0")) {
    // Israel's trunk prefix is omitted in E.164. Do not guess a country for
    // numbers without a trunk prefix or an explicit international prefix.
    if (!/^0[2-9]\d{7,8}$/.test(international)) return null;
    international = `+972${international.slice(1)}`;
  }

  if (!/^\+[1-9]\d{6,14}$/.test(international)) return null;
  // +9720... is a common accidental combination of country and trunk prefixes.
  if (international.startsWith("+9720")) return null;
  return international;
}

/** Validate a new destination after stripping the domestic trunk or country prefix. */
export function normalizePhone(input: string): string | null {
  const phone = contactPhoneKey(input);
  if (!phone?.startsWith("+972")) return phone;
  // Israeli numbering plan §2.1: seven local digits after an area (A) or network (5R/7P).
  const subscriber = phone.slice(4);
  if (/^[23489]/.test(subscriber) && subscriber.length !== 8) return null;
  if (/^[57]/.test(subscriber) && subscriber.length !== 9) return null;
  return phone;
}

function parseDelimited(text: string, delimiter: string, headerOnly = false): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let state: "start" | "plain" | "quoted" | "closed" = "start";

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (state === "quoted") {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else state = "closed";
    } else if (char === delimiter) {
      row.push(cell);
      cell = "";
      state = "start";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      if (headerOnly) return rows;
      row = [];
      cell = "";
      state = "start";
    } else if (state === "closed") {
      if (char === " " || char === "\t") continue;
      // While probing the header this can simply mean the delimiter is wrong.
      if (headerOnly) return [];
      throw new Error("מבנה המרכאות בקובץ אנשי הקשר אינו תקין. בדקו את הקובץ ונסו שוב.");
    } else if (state === "start" && char === '"') {
      state = "quoted";
    } else {
      // A quote inside a plain field (רו"ח, דוא"ל) belongs to that field.
      // It must never consume a separator or the next contact's line.
      if (char !== " " && char !== "\t") state = "plain";
      cell += char;
    }
  }
  if (state === "quoted") {
    if (headerOnly) return [];
    throw new Error("קובץ אנשי הקשר מכיל מרכאות שאינן סגורות");
  }
  if (row.length || cell) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const NAME_HEADERS = new Set(["שם", "שם מלא", "name", "full name", "contact name", "display name"]);
const FIRST_NAME_HEADERS = new Set(["שם פרטי", "first name", "given name"]);
const LAST_NAME_HEADERS = new Set(["שם משפחה", "last name", "family name", "surname"]);

function isPhoneHeader(header: string): boolean {
  return (
    /^(טלפון|נייד|סלולרי|מספר טלפון|phone|mobile|cell|telephone|tel)(\s*\d+|\s*[-_ ]\s*(home|work|mobile))?$/.test(
      header,
    ) ||
    /^(?:(?:מספר )?טלפון (?:נייד|סלולרי|בבית|ביתי|בעבודה|נוסף)|מספר (?:נייד|סלולרי))(?: \d+)?$/.test(
      header,
    ) ||
    /^(mobile|home|work) phone$/.test(header)
  );
}

function isNonPhoneLabel(label: string | undefined) {
  const text = contactName(label).replace(/^_\$!<([^<>]+)>!\$_$/, "$1");
  return /^(?:(?:(?:work|home|other)\s*)?(?:fax|pager)|(?:פקס|זימונית|ביפר)(?: בבית| בעבודה)?)$/i.test(
    text,
  );
}

/** Use identical column selection for an export and for rows copied from it. */
function contactColumns(header: readonly string[]) {
  const headers = header.map((cell) => cell.trim().replace(/\s+/gu, " ").toLowerCase());
  const nameColumn = headers.findIndex((key) => NAME_HEADERS.has(key));
  const firstNameColumn = headers.findIndex((key) => FIRST_NAME_HEADERS.has(key));
  const lastNameColumn = headers.findIndex((key) => LAST_NAME_HEADERS.has(key));
  // A joined sheet can contain both Phone 1 and טלפון 1. Only share labels
  // across languages when there is a single destination column for that slot.
  const phoneColumns: { index: number; types: number[] }[] = [];
  const bySlot = new Map<string, Map<string, number[]>>();
  const labels: { slot: string; prefix: string; index: number }[] = [];
  headers.forEach((key, index) => {
    const field =
      /^(phone|טלפון)\s*(\d+)(?:\s*[-\u05be\u2010-\u2013]\s*(value|ערך|label|type|סוג|תווית))?$/.exec(
        key,
      );
    if (!field) {
      if (isPhoneHeader(key)) phoneColumns.push({ index, types: [] });
      return;
    }
    const [, prefix, slot, kind] = field;
    if (kind && kind !== "value" && kind !== "ערך") {
      labels.push({ slot, prefix, index });
      return;
    }
    const columns = bySlot.get(slot) ?? new Map<string, number[]>();
    const types = columns.get(prefix) ?? [];
    columns.set(prefix, types);
    bySlot.set(slot, columns);
    phoneColumns.push({ index, types });
  });
  for (const { slot, prefix, index } of labels) {
    const columns = bySlot.get(slot);
    if (!columns) continue;
    for (const [language, types] of columns) {
      if (columns.size === 1 || language === prefix) types.push(index);
    }
  }
  if ((nameColumn < 0 && firstNameColumn < 0 && lastNameColumn < 0) || !phoneColumns.length)
    return null;

  return (row: string[]): RawContact => {
    const givenName = contactName(row[firstNameColumn]);
    const familyName = contactName(row[lastNameColumn]);
    const fullName =
      contactName(row[nameColumn]) || [givenName, familyName].filter(Boolean).join(" ");
    return {
      fullName,
      phones: phoneColumns
        .flatMap(({ index, types }) => {
          const values = (row[index] ?? "").split(":::");
          if (!types.length) return values;
          const descriptions = types.map((column) => row[column].split(":::"));
          return values.filter(
            (_, i) =>
              !descriptions.some((parts) =>
                isNonPhoneLabel(parts.length === 1 ? parts[0] : parts[i]),
              ),
          );
        })
        .map((phone) => phone.trim())
        .filter(Boolean),
      ...(givenName || startsWithFamilyName(fullName, familyName) ? { givenName } : {}),
    };
  };
}

function contactDelimiter(source: string) {
  let delimiter = ",";
  let width = 0;
  for (const candidate of [",", ";", "\t"]) {
    const columns = parseDelimited(source, candidate, true)[0]?.length ?? 0;
    if (columns > width) {
      delimiter = candidate;
      width = columns;
    }
  }
  return delimiter;
}

function pastedTable(headerLine: string) {
  const delimiter = contactDelimiter(headerLine);
  const header = parseDelimited(headerLine, delimiter, true)[0];
  if (!header) return null;
  const read = contactColumns(header);
  if (!read) return null;
  const simple = header.length === 2 && NAME_HEADERS.has(header[0].trim().toLowerCase());
  const parse = (line: string) => {
    // Preserve edge tabs. A missing cell must not shift a private value into a phone field.
    const row = parseDelimited(line, delimiter)[0];
    if (!row || row.length !== header.length) return null;
    const contact = read(row);
    if (
      !/\p{L}/u.test(contact.fullName) ||
      contact.fullName.replace(/\D/g, "").length >= 7 ||
      !contact.phones.length ||
      contact.phones.some((phone) => !normalizePhone(phone))
    )
      return null;
    return contact;
  };
  return { delimiter, simple, parse };
}

/** Only parse deliberately supplied contacts. Never guess from a chat or keep a partial list. */
export function parsePastedContacts(
  text: string,
):
  | { ok: true; contacts: RawContact[] }
  | { ok: false; line: number | null; format?: "table" | "vcard" } {
  if (/^\s*BEGIN:VCARD(?:\r|\n|\u2028|\u2029|$)/i.test(text)) {
    try {
      const cards = parseVCardContacts(text.trim().replace(/[\u2028\u2029]/g, "\n"), {
        strictPaste: true,
      });
      if (cards.length) return { ok: true, contacts: cards };
    } catch {
      // Never echo clipboard contents or pass broken vCard lines to the free-text parser.
    }
    return { ok: false, line: null, format: "vcard" };
  }
  const contacts: RawContact[] = [];
  let first = true;
  let table: ReturnType<typeof pastedTable> = null;
  for (const [index, raw] of text.split(/\r\n?|[\n\u2028\u2029]/).entries()) {
    const source = raw.replace(/\p{Bidi_Control}/gu, "");
    const line = source.trim();
    if (!line) continue;
    if (first) {
      first = false;
      table = pastedTable(source);
      if (table) continue;
    }
    // A simple name/phone header can precede free-text pairs too. Use the
    // column delimiter when present so a comma inside a name stays in the name.
    if (table && (!table.simple || source.includes(table.delimiter))) {
      try {
        const contact = table.parse(source);
        if (contact) {
          contacts.push(contact);
          continue;
        }
      } catch {
        // An unmatched quote cannot consume another recipient's line.
      }
      return { ok: false, line: index + 1, format: "table" };
    }
    const cells = line.split(/[,\t;]/).map((part) => part.trim());

    let [fullName, phone] = cells;
    if (cells.length === 1) {
      // Start at the first number, not the last space in an international phone.
      const start = line.search(/[+\d]/);
      const split = line[start - 1] === "(" ? start - 1 : start;
      if (split <= 0 || !/\s/.test(line[split - 1])) return { ok: false, line: index + 1 };
      fullName = line
        .slice(0, split)
        .trim()
        .replace(/\s[-–—]$/, "")
        .trimEnd();
      phone = line.slice(split);
    }
    // A number left in the name could silently route the invitation to another
    // column. Seven digits can already be a full number under normalizePhone.
    if (
      cells.length > 2 ||
      !/\p{L}/u.test(fullName) ||
      fullName.replace(/\D/g, "").length >= 7 ||
      !normalizePhone(phone)
    )
      return { ok: false, line: index + 1 };
    contacts.push({ fullName, phones: [phone] });
  }
  return contacts.length ? { ok: true, contacts } : { ok: false, line: null };
}

export const CONTACT_CSV_ENCODING_ERROR =
  "לא הצלחנו לקרוא את קידוד קובץ ה־CSV. שמרו אותו כ־CSV בקידוד UTF-8 או כקובץ XLSX ונסו שוב.";

/** Parse a local CSV export without sending its contents to a server. */
export function parseContactCsv(text: string): RawContact[] {
  // RTL exports may wrap even the quotes around a header or a phone label.
  const source = text.replace(/\p{Bidi_Control}/gu, "").replace(/^\uFEFF/, "");
  if (source.includes("\uFFFD") || source.includes("\0"))
    throw new Error(CONTACT_CSV_ENCODING_ERROR);
  const rows = parseDelimited(source, contactDelimiter(source));
  if (!rows.length) return [];

  const read = contactColumns(rows[0]);
  if (!read) {
    throw new Error("לא נמצאו עמודות שם וטלפון בקובץ אנשי הקשר");
  }

  const contacts: RawContact[] = [];
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    if (!row.some((cell) => cell.trim())) continue;
    // A missing separator can put a private value in the phone column.
    if (row.length !== rows[0].length)
      throw new Error(
        `ברשומה ${index + 1} מספר העמודות שונה מהכותרת. בדקו את המפרידים והשאירו תא ריק לכל פרט חסר.`,
      );
    contacts.push(read(row));
  }
  return contacts;
}

function unescapeVCard(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_match, escaped: string) =>
    escaped.toLowerCase() === "n" ? "\n" : escaped,
  );
}

function vCardNameFields(value: string) {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    // Consume escape pairs first. A literal backslash can end a name before a delimiter.
    if (value[i] === "\\") {
      i++;
    } else if (value[i] === ";") {
      fields.push(value.slice(start, i));
      // Keep the rest together so malformed bytes in unused fields still reject the card.
      if (fields.length === 2) return [...fields, value.slice(i + 1)];
      start = i + 1;
    }
  }
  fields.push(value.slice(start));
  return fields;
}

const VCARD_BOUNDARY_ERROR = "קובץ ה־VCF לא שלם או שהמבנה שלו שגוי. ייצאו אותו מחדש ונסו שוב.";
const VCARD_ENCODING_ERROR =
  "קידוד שם או טלפון בקובץ VCF אינו תקין. יש לייצא את הקובץ מחדש ב־UTF-8.";

function decodeVCardValue(value: string, quotedPrintable: boolean): string {
  if (!quotedPrintable) return value;
  try {
    // Decode the UTF-8 bytes only after rejoining physical lines. A literal % is data.
    return decodeURIComponent(value.replaceAll("%", "%25").replaceAll("=", "%"));
  } catch {
    throw new Error(VCARD_ENCODING_ERROR);
  }
}

// RFC 6350 §3.3 allows colons and semicolons inside quoted parameters.
// Stop at the first unquoted colon, leaving the value and its folding intact.
export function readVCardHeader(lines: readonly string[], index: number) {
  let inQuotes = false;
  let key: string | undefined;
  let group = "";
  let quotedPrintable = false;
  let base64 = false;
  let nonPhone = false;
  let phone = false;
  const preferences: number[] = [];
  const fragments: string[] = [];
  let start = 0;
  for (;;) {
    const line = lines[index];
    for (let i = start; i < line.length; i++) {
      const char = line[i];
      if (char === '"') inQuotes = !inQuotes;
      if (inQuotes || (char !== ":" && char !== ";")) continue;
      fragments.push(line.slice(start, i));
      const part = fragments.join("");
      fragments.length = 0;
      if (key === undefined) {
        const dot = part.lastIndexOf(".");
        if (dot !== -1) group = part.slice(0, dot).toUpperCase();
        key = part.slice(dot + 1).toUpperCase();
      } else if (/^ENCODING=(?:QUOTED-PRINTABLE|"QUOTED-PRINTABLE")$/i.test(part))
        quotedPrintable = true;
      else if (/^ENCODING=(?:BASE64|"BASE64"|B|"B")$/i.test(part)) base64 = true;
      else if (key === "TEL" && /^PREF=/i.test(part)) {
        const rank = part.slice(5);
        preferences.push(/^(?:[1-9]\d?|100)$/.test(rank) ? Number(rank) : 0);
      } else if (key === "TEL" && (!part.includes("=") || /^TYPE=/i.test(part))) {
        // vCard 2.1 bare parameters and RFC 6350 §6.4.1 repeated or grouped types.
        // An explicit phone type takes precedence on a shared line.
        const types = part
          .replace(/^TYPE=/i, "")
          .replaceAll('"', "")
          .split(",");
        for (const type of types) {
          if (/^pref$/i.test(type.trim())) preferences.push(1);
          if (/^(fax|pager)$/i.test(type.trim())) nonPhone = true;
          if (/^(voice|cell|text|textphone)$/i.test(type.trim())) phone = true;
        }
      }
      if (char === ":")
        return {
          key,
          group,
          hasPhoneType: phone,
          preference: preferences.length === 1 && preferences[0] ? preferences[0] : undefined,
          quotedPrintable,
          base64,
          nonPhoneOnly: nonPhone && !phone,
          index,
          value: line.slice(i + 1),
        };
      start = i + 1;
    }
    if (!/^[ \t]/.test(lines[index + 1])) {
      if (inQuotes) throw new Error(VCARD_BOUNDARY_ERROR);
      return null;
    }
    fragments.push(line.slice(start));
    index++;
    start = 1;
  }
}

type VCardPhone = { value: string; group: string; preference?: number };

function preferredVCardPhone(phones: VCardPhone[]) {
  if (phones.length < 2 || !phones.some((field) => field.preference)) return;
  const valid = new Set<string>();
  let best = Infinity;
  let preferred: string | undefined;
  for (const { value, preference } of phones) {
    const number = normalizePhone(value);
    if (!number) continue;
    valid.add(number);
    if (preference === undefined) continue;
    if (preference < best) {
      best = preference;
      preferred = number;
    } else if (preference === best && number !== preferred) {
      preferred = undefined;
    }
  }
  return valid.size > 1 ? preferred : undefined;
}

/** Read only names and telephones from UTF-8 vCards, including 2.1 quoted-printable exports. */
export function parseVCardContacts(text: string, { strictPaste = false } = {}): RawContact[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const contacts: RawContact[] = [];
  let card: RawContact | null = null;
  let familyName = "";
  // A grouped X-ABLabel can follow its TEL. Match by field, never by phone value.
  const phoneFields: VCardPhone[] = [];
  const nonPhoneGroups = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^BEGIN:VCARD$/i.test(line)) {
      if (card) throw new Error(VCARD_BOUNDARY_ERROR);
      card = { fullName: "", phones: [] };
      familyName = "";
      phoneFields.length = 0;
      nonPhoneGroups.clear();
      continue;
    }
    if (/^END:VCARD$/i.test(line)) {
      if (!card) throw new Error(VCARD_BOUNDARY_ERROR);
      const phones = phoneFields.filter(({ group }) => !nonPhoneGroups.has(group));
      card.phones = phones.map(({ value }) => value);
      const preferred = preferredVCardPhone(phones);
      if (preferred) card.preferredPhone = preferred;
      card.fullName ||= [card.givenName, familyName].filter(Boolean).join(" ");
      if (!card.givenName && startsWithFamilyName(card.fullName, familyName)) card.givenName = "";
      if (strictPaste && !card.fullName && !card.phones.some(Boolean))
        throw new Error(VCARD_BOUNDARY_ERROR);
      contacts.push(card);
      card = null;
      continue;
    }

    // A folded property needs a real first line. Never promote a detached
    // continuation after an empty line to a new name or phone number.
    if (strictPaste && !card && line.trim()) throw new Error(VCARD_BOUNDARY_ERROR);
    if (!card || !line || /^[ \t]/.test(line)) continue;
    const header = readVCardHeader(lines, index);
    if (!header) continue;
    index = header.index;
    const { key, quotedPrintable: quoted } = header;
    const groupedLabel = key === "X-ABLABEL" && !!header.group && !header.base64;
    const keep =
      groupedLabel || key === "FN" || key === "N" || (key === "TEL" && !header.nonPhoneOnly);
    // Consume continuations even for ignored fields. A NOTE may contain text resembling TEL.
    const parts: string[] = [];
    let part = header.value;
    while (index + 1 < lines.length) {
      const next = lines[index + 1];
      const soft = quoted && part.endsWith("=");
      const folded = /^[ \t]/.test(next);
      if (!soft && !folded) break;
      const continuation = folded ? next.slice(1) : next;
      if (soft && keep && /^[\w.-]+(?:;[^:]*)?:/.test(continuation))
        throw new Error(VCARD_ENCODING_ERROR);
      if (/^(BEGIN|END):VCARD$/i.test(next)) break;
      if (keep) parts.push(soft ? part.slice(0, -1) : part);
      part = continuation;
      index++;
    }
    if (!keep) continue;
    parts.push(part);
    // Split the wire representation first. An encoded =3B is part of a name,
    // and an encoded backslash must not consume the next field separator.
    const raw = parts.join("");
    const fields = key === "N" ? vCardNameFields(raw) : [raw];
    const [value, given = ""] = fields.map((field) => {
      const decoded = decodeVCardValue(field, quoted);
      if (decoded.includes("\uFFFD") || decoded.includes("\0"))
        throw new Error(VCARD_ENCODING_ERROR);
      return decoded;
    });
    if (key === "FN") card.fullName ||= contactName(unescapeVCard(value));
    if (key === "N" && !card.givenName && !familyName) {
      familyName = contactName(unescapeVCard(value));
      const name = contactName(unescapeVCard(given));
      if (name) card.givenName = name;
    }
    if (groupedLabel && isNonPhoneLabel(value)) nonPhoneGroups.add(header.group);
    if (key === "TEL") {
      phoneFields.push({
        group: header.hasPhoneType ? "" : header.group,
        preference: header.preference,
        value: value.replace(/^tel:/i, "").trim(),
      });
    }
  }
  if (card) throw new Error(VCARD_BOUNDARY_ERROR);
  return contacts;
}

/** Classify local rows against one another and existing guests before any save. */
export function prepareContactPreview(
  contacts: RawContact[],
  existingGuests: readonly ExistingGuestPhone[],
  source: "new" | "saved" = "new",
): ContactPreview[] {
  const existing = new Map<string, string>();
  for (const guest of existingGuests) {
    const phone = guest.phone ? normalizePhone(guest.phone) : null;
    if (phone) existing.set(phone, guest.id);
  }
  const seen = new Set<string>();

  // A saved selection, its shared-number flags and a pending request refer to
  // the original slots. Never substitute a different phone during restoration.
  const normalize = source === "saved" ? contactPhoneKey : normalizePhone;
  return contacts.map((contact) => {
    const fullName = contactName(contact.fullName);
    const normalizedPhones = [
      ...new Set(contact.phones.map(normalize).filter((phone): phone is string => Boolean(phone))),
    ];
    const [primary, ...additionalMatches] = normalizedPhones.flatMap((phone) => {
      const guestId = existing.get(phone);
      return guestId ? [{ phone, guestId }] : [];
    });
    const existingGuestId = primary?.guestId;
    const matchedPhone = primary?.phone ?? normalizedPhones.find((phone) => seen.has(phone));
    let status: ContactPreviewStatus = "ready";
    if (!fullName) status = "missing_name";
    else if (!contact.phones.length) status = "missing_phone";
    else if (
      !normalizedPhones.length ||
      (source === "saved" && !normalizedPhones.some(normalizePhone))
    )
      status = "invalid_phone";
    else if (existingGuestId) status = "existing_guest";
    else if (matchedPhone) status = "duplicate_import";
    if (status !== "missing_name" && status !== "missing_phone" && status !== "invalid_phone") {
      normalizedPhones.forEach((phone) => seen.add(phone));
    }

    return {
      ...contact,
      fullName,
      normalizedPhones,
      selectedPhone:
        source === "new" &&
        status === "ready" &&
        contact.preferredPhone &&
        normalizedPhones.includes(contact.preferredPhone)
          ? contact.preferredPhone
          : (normalizedPhones[0] ?? null),
      status,
      ...(matchedPhone ? { matchedPhone } : {}),
      ...(existingGuestId ? { existingGuestId } : {}),
      ...(additionalMatches.length ? { additionalMatches } : {}),
    };
  });
}

export function canCorrectContact(row: ContactPreview) {
  return (
    !row.existingGuestId &&
    (row.status === "missing_name" ||
      row.status === "missing_phone" ||
      row.status === "invalid_phone")
  );
}

type ContactCorrection =
  | { ok: true; row: ContactPreview }
  | {
      ok: false;
      reason: "locked" | "missing_name" | "invalid_phone" | "existing_guest" | "duplicate_import";
    };

/** Fill only missing fields. Earlier incomplete rows must not take priority over later decisions. */
export function correctContactPreview(
  rows: readonly ContactPreview[],
  index: number,
  input: { fullName: string; phone: string },
  existingGuests: readonly ExistingGuestPhone[],
): ContactCorrection {
  const original = rows[index];
  if (!original || !canCorrectContact(original)) return { ok: false, reason: "locked" };
  const fullName = contactName(original.fullName) || contactName(input.fullName);
  if (!fullName) return { ok: false, reason: "missing_name" };
  const keepPhones = original.status !== "invalid_phone" && original.normalizedPhones.length > 0;
  const [candidate] = prepareContactPreview(
    [
      {
        fullName,
        phones: keepPhones ? original.phones : [input.phone.trim()],
        ...(keepPhones && original.preferredPhone
          ? { preferredPhone: original.preferredPhone }
          : {}),
        // Dropping a known greeting must not enable a new guess from the display name.
        ...(original.givenName !== undefined
          ? { givenName: keepPhones ? original.givenName : "" }
          : {}),
        ...(original.photo ? { photo: original.photo } : {}),
      },
    ],
    existingGuests,
  );
  if (!candidate.selectedPhone) return { ok: false, reason: "invalid_phone" };
  if (candidate.existingGuestId) return { ok: false, reason: "existing_guest" };

  const numbers = new Set(candidate.normalizedPhones);
  if (
    rows.some(
      (other, i) =>
        i !== index &&
        other.status !== "missing_name" &&
        other.normalizedPhones.some((phone) => numbers.has(phone)),
    )
  )
    return { ok: false, reason: "duplicate_import" };
  return { ok: true, row: candidate };
}
