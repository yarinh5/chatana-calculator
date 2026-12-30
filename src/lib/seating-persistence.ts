import { isSeatDistribution } from "./seating-domain.ts";
import type {
  HallObject,
  SeatingAssignment,
  SeatingHall,
  SeatingPlan,
  SeatingTable,
} from "./seating-domain.ts";

export type SavedSeatingLayout = {
  id: string;
  eventId: string;
  name: string;
  isActive: boolean;
  version: number;
  plan: SeatingPlan;
  updatedAt: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TABLE_SHAPES = ["round", "square", "rectangle"] as const;
const OBJECT_KINDS = [
  "dance_floor",
  "canopy",
  "stage",
  "dj",
  "bar",
  "entrance",
  "exit",
  "reception",
  "gift_station",
  "buffet",
  "wall",
  "zone",
  "custom",
] as const;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return value;
}

function uuid(value: unknown): string {
  const id = string(value);
  if (!UUID.test(id)) throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return id;
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return value;
}

function positive(value: unknown): number {
  const result = number(value);
  if (result <= 0) throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return result;
}

function integer(value: unknown): number {
  const result = number(value);
  if (!Number.isSafeInteger(result) || result < 1)
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return result;
}

function optionalString(value: unknown): string | undefined {
  return value == null ? undefined : string(value);
}

function optionalNumber(value: unknown): number | undefined {
  return value == null ? undefined : positive(value);
}

function choice<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  if (typeof value !== "string" || !choices.includes(value))
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return value as T[number];
}

function hall(value: unknown): SeatingHall {
  const item = object(value);
  return {
    widthMeters: positive(item.widthMeters),
    lengthMeters: positive(item.lengthMeters),
    unit: choice(item.unit, ["m", "ft"] as const),
    shape: choice(item.shape, ["rectangle", "oval"] as const),
  };
}

function parseBackground(value: unknown): NonNullable<SeatingPlan["background"]> {
  const item = object(value);
  const scale = number(item.scale);
  const opacity = number(item.opacity);
  if (scale < 0.5 || scale > 2.5 || opacity < 0.1 || opacity > 1) {
    throw new Error("מידות תמונת הרקע אינן תקינות.");
  }
  return {
    id: uuid(item.id),
    fit: choice(item.fit, ["contain", "cover"] as const),
    scale,
    opacity,
  };
}

function table(value: unknown): SeatingTable {
  const item = object(value);
  const shape = choice(item.shape, TABLE_SHAPES);
  const capacity = integer(item.capacity);
  const seatsBySide = item.seatsBySide;
  if (seatsBySide != null && (shape !== "rectangle" || !isSeatDistribution(seatsBySide, capacity)))
    throw new Error("חלוקת המושבים בסקיצה אינה תקינה.");
  const widthMeters = optionalNumber(item.widthMeters);
  const depthMeters = optionalNumber(item.depthMeters);
  const zone = optionalString(item.zone);
  const notes = optionalString(item.notes);
  return {
    id: uuid(item.id),
    number: integer(item.number),
    name: string(item.name),
    shape,
    capacity,
    ...(seatsBySide == null ? {} : { seatsBySide }),
    x: number(item.x),
    y: number(item.y),
    rotation: number(item.rotation),
    locked: boolean(item.locked),
    ...(widthMeters === undefined ? {} : { widthMeters }),
    ...(depthMeters === undefined ? {} : { depthMeters }),
    ...(zone === undefined ? {} : { zone }),
    ...(notes === undefined ? {} : { notes }),
  };
}

function hallObject(value: unknown): HallObject {
  const item = object(value);
  return {
    id: uuid(item.id),
    kind: choice(item.kind, OBJECT_KINDS),
    label: string(item.label),
    x: number(item.x),
    y: number(item.y),
    width: positive(item.width),
    height: positive(item.height),
    rotation: number(item.rotation),
    locked: boolean(item.locked),
  };
}

function assignment(value: unknown): SeatingAssignment {
  const item = object(value);
  return {
    id: uuid(item.id),
    tableId: uuid(item.tableId),
    guestId: uuid(item.guestId),
    memberId: item.memberId == null ? null : uuid(item.memberId),
    count: integer(item.count),
    seatNumber: item.seatNumber == null ? null : integer(item.seatNumber),
  };
}

export function parseSeatingPlan(value: unknown): SeatingPlan {
  const item = object(value);
  if (
    !Array.isArray(item.tables) ||
    !Array.isArray(item.objects) ||
    !Array.isArray(item.assignments)
  )
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  const tables = item.tables.map(table);
  const objects = item.objects.map(hallObject);
  const assignments = item.assignments.map(assignment);
  const tableIds = new Set(tables.map((row) => row.id));
  if (assignments.some((row) => !tableIds.has(row.tableId)))
    throw new Error("נתוני סקיצת האולם אינם תקינים.");
  return {
    hall: hall(item.hall),
    tables,
    objects,
    assignments,
    ...(item.background == null ? {} : { background: parseBackground(item.background) }),
  };
}

export function parseSeatingLayouts(value: unknown, eventId: string): SavedSeatingLayout[] {
  if (!Array.isArray(value)) throw new Error("לא הצלחנו לקרוא את חלופות הסקיצה.");
  const rows = value.map((value) => {
    const item = object(value);
    if (item.event_id !== eventId || typeof item.is_active !== "boolean")
      throw new Error("התקבלו חלופות של אירוע אחר או נתוני סקיצה לא תקינים.");
    return {
      id: uuid(item.id),
      eventId,
      name: string(item.name),
      isActive: item.is_active,
      version: integer(item.version),
      plan: parseSeatingPlan(item.plan),
      updatedAt: string(item.updated_at),
    };
  });
  if (
    new Set(rows.map((row) => row.id)).size !== rows.length ||
    rows.filter((row) => row.isActive).length > 1
  )
    throw new Error("נתוני חלופות הסקיצה אינם עקביים.");
  return rows;
}

export function parseSeatingSave(value: unknown): { id: string; version: number } {
  if (!Array.isArray(value) || value.length !== 1)
    throw new Error("שמירת הסקיצה לא אומתה. רעננו את החלופות לפני ניסיון נוסף.");
  const row = object(value[0]);
  return { id: uuid(row.id), version: integer(row.version) };
}

export function snapshotSeatingLayout(name: string, plan: SeatingPlan): string {
  // list_seating_layouts returns tables by number and other records by ID.
  // Compare that order without rearranging the canvas or its undo history.
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  const ordered = {
    ...plan,
    background: plan.background ?? undefined,
    tables: [...plan.tables].sort((a, b) => a.number - b.number || byId(a, b)),
    objects: [...plan.objects].sort(byId),
    assignments: [...plan.assignments].sort(byId),
  };
  return JSON.stringify({ name, plan: ordered }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
        )
      : value,
  );
}
