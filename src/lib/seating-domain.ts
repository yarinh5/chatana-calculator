export const TABLE_SIDES = ["top", "right", "bottom", "left"] as const;
type TableSide = (typeof TABLE_SIDES)[number];
export type SeatsBySide = Record<TableSide, number>;
export const SIDE_LABELS = { top: "למעלה", right: "מימין", bottom: "למטה", left: "משמאל" };

export type SeatingTable = {
  id: string;
  number: number;
  name: string;
  shape: "round" | "square" | "rectangle";
  capacity: number;
  /** Clockwise, starting at the top left before rotation. Absent means automatic. */
  seatsBySide?: SeatsBySide;
  x: number;
  y: number;
  rotation: number;
  locked: boolean;
  /** Optional physical dimensions; absent fields retain legacy drawing size. */
  widthMeters?: number;
  depthMeters?: number;
  zone?: string;
  notes?: string;
};

/** Rendering threshold only; table capacity and seat numbers are not limited by this value. */
export const SEATING_SEAT_VISUAL_LIMIT = 100;

export function isSeatDistribution(value: unknown, capacity: number): value is SeatsBySide {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4 ||
    !positiveInteger(capacity)
  )
    return false;
  const counts = value as Partial<SeatsBySide>;
  return (
    TABLE_SIDES.every((side) => {
      const n = counts[side];
      return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    }) && TABLE_SIDES.reduce((total, side) => total + (counts[side] ?? 0), 0) === capacity
  );
}

export function seatSideRanges(sides: SeatsBySide) {
  let first = 1;
  return TABLE_SIDES.flatMap((side) => {
    const count = sides[side];
    if (!count) return [];
    const range = { side, label: SIDE_LABELS[side], first, last: first + count - 1 };
    first += count;
    return [range];
  });
}

/** Position of a one-based seat number in a table detail diagram. */
export function seatDiagramPosition(
  shape: SeatingTable["shape"],
  seatNumber: number,
  capacity: number,
  sides?: SeatsBySide,
): { x: number; y: number } {
  if (
    !["round", "square", "rectangle"].includes(shape) ||
    !Number.isSafeInteger(capacity) ||
    capacity < 1 ||
    !Number.isSafeInteger(seatNumber) ||
    seatNumber < 1 ||
    seatNumber > capacity
  ) {
    throw new Error("מספר מושב או צורת שולחן אינם תקינים");
  }
  if (sides) {
    if (shape !== "rectangle" || !isSeatDistribution(sides, capacity))
      throw new Error("חלוקת המושבים אינה תואמת לשולחן");
    const { side, first } = seatSideRanges(sides).find((range) => seatNumber <= range.last)!;
    // Space chair centres half a step away from each corner.
    const offset = (2 * (seatNumber - first) + 1 - sides[side]) / sides[side];
    switch (side) {
      case "top":
        return { x: offset * 76, y: -65 };
      case "right":
        return { x: 105, y: offset * 46 };
      case "bottom":
        return { x: -offset * 76, y: 65 };
      case "left":
        return { x: -105, y: -offset * 46 };
    }
  }
  const fraction = (seatNumber - 1) / capacity;
  if (shape === "round") {
    const angle = -Math.PI / 2 + fraction * 2 * Math.PI;
    return { x: 96 * Math.cos(angle), y: 96 * Math.sin(angle) };
  }
  const halfWidth = shape === "rectangle" ? 105 : 85;
  const halfHeight = shape === "rectangle" ? 65 : 85;
  const width = halfWidth * 2;
  const height = halfHeight * 2;
  const perimeter = 2 * (width + height);
  const distance = (fraction * perimeter + halfWidth) % perimeter;
  if (distance <= width) return { x: -halfWidth + distance, y: -halfHeight };
  if (distance <= width + height) return { x: halfWidth, y: -halfHeight + distance - width };
  if (distance <= 2 * width + height)
    return { x: halfWidth - (distance - width - height), y: halfHeight };
  return { x: -halfWidth, y: halfHeight - (distance - 2 * width - height) };
}

export type HallObject = {
  id: string;
  kind:
    | "dance_floor"
    | "canopy"
    | "stage"
    | "dj"
    | "bar"
    | "entrance"
    | "exit"
    | "reception"
    | "gift_station"
    | "buffet"
    | "wall"
    | "zone"
    | "custom";
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  locked: boolean;
};

export type SeatingGuest = { id: string; groupSize: number; memberIds?: readonly string[] };

/** A named member uses one place; an unnamed group allotment may use several. */
export type SeatingAssignment = {
  id: string;
  tableId: string;
  guestId: string;
  memberId: string | null;
  count: number;
  seatNumber: number | null;
};

export type SeatingBackground = {
  id: string;
  fit: BackgroundFit;
  scale: number;
  opacity: number;
};

export type SeatingPlan = {
  background?: SeatingBackground;
  tables: readonly SeatingTable[];
  objects: readonly HallObject[];
  assignments: readonly SeatingAssignment[];
  hall?: SeatingHall;
};

export function nextSeatingTableNumber(tables: readonly SeatingTable[]): number {
  const used = new Set<number>();
  let largest = 0;
  for (const table of tables) {
    if (!Number.isSafeInteger(table.number) || table.number < 1 || used.has(table.number)) {
      throw new Error("מספרי השולחנות אינם תקינים או ייחודיים");
    }
    used.add(table.number);
    largest = Math.max(largest, table.number);
  }
  if (largest === Number.MAX_SAFE_INTEGER) throw new Error("לא ניתן להוסיף מספר שולחן נוסף");
  return largest + 1;
}

export function seatingTableLabel(table: Pick<SeatingTable, "number" | "name">): string {
  const numberLabel = `שולחן ${table.number}`;
  const name = table.name.trim();
  return name && name !== numberLabel ? `${numberLabel} · ${name}` : numberLabel;
}

export type SeatingOccupancyState = "empty" | "partial" | "full" | "over";

/** Capacity reductions preserve assignments, so an existing table can be over capacity. */
export function seatingOccupancyState(occupied: number, capacity: number): SeatingOccupancyState {
  if (occupied > capacity) return "over";
  if (occupied === capacity) return "full";
  return occupied > 0 ? "partial" : "empty";
}

export function changeSeatingTableNumber(
  plan: SeatingPlan,
  tableId: string,
  number: number,
): SeatingPlan {
  const table = plan.tables.find((item) => item.id === tableId);
  if (!table) throw new Error("השולחן לא נמצא");
  if (table.locked) throw new Error("השולחן נעול");
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("מספר שולחן חייב להיות חיובי ושלם");
  if (plan.tables.some((item) => item.id !== tableId && item.number === number)) {
    throw new Error("מספר השולחן כבר בשימוש");
  }
  if (number === table.number) return plan;
  const name = table.name === `שולחן ${table.number}` ? `שולחן ${number}` : table.name;
  return {
    ...plan,
    tables: plan.tables.map((item) => (item.id === tableId ? { ...item, number, name } : item)),
  };
}

export type SeatingHall = {
  widthMeters: number;
  lengthMeters: number;
  unit: "m" | "ft";
  shape: "rectangle" | "oval";
};

export const DEFAULT_HALL: SeatingHall = {
  widthMeters: 20,
  lengthMeters: 13,
  unit: "m",
  shape: "rectangle",
};

export function hallForPlan(plan: SeatingPlan): SeatingHall {
  return plan.hall ?? DEFAULT_HALL;
}

export function hallCanvasSize(hall: SeatingHall) {
  return { width: hall.widthMeters * 50, height: hall.lengthMeters * 50 };
}

/** Hall coordinates: 50 SVG units represent one metre. */
export const SEATING_GRID_STEP = 25;

export function snapHallPoint(x: number, y: number, step = SEATING_GRID_STEP) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(step) || step <= 0)
    throw new Error("מיקום הרשת אינו תקין");
  return { x: Math.round(x / step) * step, y: Math.round(y / step) * step };
}

export type SeatingViewport = { x: number; y: number; width: number; height: number };
export type PointerPosition = { x: number; y: number };

/** Keeps the hall point under the old gesture center under the new center. */
export function pinchSeatingViewport(
  view: SeatingViewport,
  rect: { left: number; top: number; width: number; height: number },
  before: readonly [PointerPosition, PointerPosition],
  after: readonly [PointerPosition, PointerPosition],
  hall: SeatingHall,
): SeatingViewport {
  const distance = (points: readonly [PointerPosition, PointerPosition]) =>
    Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  const previousDistance = distance(before);
  const nextDistance = distance(after);
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    previousDistance <= 0 ||
    nextDistance <= 0 ||
    ![
      rect.left,
      rect.top,
      rect.width,
      rect.height,
      previousDistance,
      nextDistance,
      ...before.flatMap((point) => [point.x, point.y]),
      ...after.flatMap((point) => [point.x, point.y]),
    ].every(Number.isFinite)
  )
    return view;

  const previousCenter = {
    x: (before[0].x + before[1].x) / 2,
    y: (before[0].y + before[1].y) / 2,
  };
  const nextCenter = { x: (after[0].x + after[1].x) / 2, y: (after[0].y + after[1].y) / 2 };
  const hallSize = hallCanvasSize(hall);
  const width = Math.max(
    hallSize.width / 4,
    Math.min(hallSize.width * 1.6, (view.width * previousDistance) / nextDistance),
  );
  const height = width * (hallSize.height / hallSize.width);
  const anchorX = view.x + ((previousCenter.x - rect.left) / rect.width) * view.width;
  const anchorY = view.y + ((previousCenter.y - rect.top) / rect.height) * view.height;
  return {
    x: anchorX - ((nextCenter.x - rect.left) / rect.width) * width,
    y: anchorY - ((nextCenter.y - rect.top) / rect.height) * height,
    width,
    height,
  };
}

export type BackgroundFit = "contain" | "cover";

/** Places a selected local image in hall coordinates without changing the plan. */
export function backgroundPlacement(
  imageWidth: number,
  imageHeight: number,
  hall: SeatingHall,
  fit: BackgroundFit,
  scale: number,
) {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !Number.isFinite(scale) ||
    scale < 0.25 ||
    scale > 4 ||
    !["contain", "cover"].includes(fit)
  ) {
    throw new Error("מידות או קנה מידה של תמונת הרקע אינם תקינים");
  }
  const hallSize = hallCanvasSize(hall);
  const ratio =
    (fit === "contain"
      ? Math.min(hallSize.width / imageWidth, hallSize.height / imageHeight)
      : Math.max(hallSize.width / imageWidth, hallSize.height / imageHeight)) * scale;
  const width = imageWidth * ratio;
  const height = imageHeight * ratio;
  return {
    x: (hallSize.width - width) / 2,
    y: (hallSize.height - height) / 2,
    width,
    height,
  };
}

export function hallDisplayLength(meters: number, unit: SeatingHall["unit"]): number {
  return Number((unit === "ft" ? meters / 0.3048 : meters).toFixed(2));
}

export function hallMetersFromDisplay(value: number, unit: SeatingHall["unit"]): number {
  return Number((unit === "ft" ? value * 0.3048 : value).toFixed(4));
}

/** Existing table, object and assignment coordinates stay unchanged. */
export function changeHallSettings(plan: SeatingPlan, hall: SeatingHall): SeatingPlan {
  if (
    !Number.isFinite(hall.widthMeters) ||
    !Number.isFinite(hall.lengthMeters) ||
    hall.widthMeters < 1 ||
    hall.lengthMeters < 1 ||
    hall.widthMeters > 200 ||
    hall.lengthMeters > 200 ||
    !["m", "ft"].includes(hall.unit) ||
    !["rectangle", "oval"].includes(hall.shape)
  ) {
    throw new Error("יש להזין רוחב ואורך בין 1 ל־200 מטרים וצורת אולם תקינה");
  }
  const previous = hallForPlan(plan);
  if (
    previous.widthMeters === hall.widthMeters &&
    previous.lengthMeters === hall.lengthMeters &&
    previous.unit === hall.unit &&
    previous.shape === hall.shape
  )
    return plan;
  return { ...plan, hall };
}

export type SeatingWarning =
  | { kind: "over_capacity"; tableId: string; excess: number }
  | { kind: "table_out_of_bounds"; tableId: string }
  | { kind: "group_over_assigned"; guestId: string; excess: number }
  | { kind: "duplicate_member"; memberId: string }
  | { kind: "duplicate_seat"; tableId: string; seatNumber: number }
  | { kind: "invalid_seat"; tableId: string; seatNumber: number }
  | { kind: "unknown_member"; memberId: string }
  | { kind: "object_out_of_bounds"; objectId: string }
  | { kind: "objects_overlap"; objectIds: readonly [string, string] }
  | { kind: "tables_overlap"; tableIds: readonly [string, string] }
  | { kind: "table_object_overlap"; tableId: string; objectId: string };

type SeatingPoint = { x: number; y: number };
type SeatingFootprint =
  | { kind: "circle"; centre: SeatingPoint; radius: number }
  | { kind: "rectangle"; corners: SeatingPoint[] };

/** SVG units; absorb floating-point noise at rotated edge contact only. */
const OVERLAP_TOLERANCE = 1e-9;

function rectangleCorners(
  centreX: number,
  centreY: number,
  width: number,
  height: number,
  rotation: number,
): SeatingPoint[] {
  const radians = (rotation * Math.PI) / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  return [
    [-width / 2, -height / 2],
    [width / 2, -height / 2],
    [width / 2, height / 2],
    [-width / 2, height / 2],
  ].map(([x, y]) => ({ x: centreX + x * cosine - y * sine, y: centreY + x * sine + y * cosine }));
}

/** Decorative zones may cover elements; physical objects include the 3-unit SVG stroke. */
function physicalObjectCorners(object: HallObject): SeatingPoint[] | null {
  if (
    object.kind === "zone" ||
    ![object.x, object.y, object.width, object.height, object.rotation].every(Number.isFinite) ||
    object.width <= 0 ||
    object.height <= 0
  )
    return null;
  return rectangleCorners(
    object.x + object.width / 2,
    object.y + object.height / 2,
    object.width + 3,
    object.height + 3,
    object.rotation,
  );
}

function polygonsOverlap(left: readonly SeatingPoint[], right: readonly SeatingPoint[]): boolean {
  for (const polygon of [left, right]) {
    for (let index = 0; index < polygon.length; index += 1) {
      const current = polygon[index];
      const next = polygon[(index + 1) % polygon.length];
      const axisX = current.y - next.y;
      const axisY = next.x - current.x;
      const project = (points: readonly SeatingPoint[]) =>
        points.map((point) => point.x * axisX + point.y * axisY);
      const a = project(left);
      const b = project(right);
      const tolerance = OVERLAP_TOLERANCE * Math.hypot(axisX, axisY);
      if (
        Math.max(...a) <= Math.min(...b) + tolerance ||
        Math.max(...b) <= Math.min(...a) + tolerance
      )
        return false;
    }
  }
  return true;
}

/** Collision footprints follow the drawn 3-unit stroke; hall bounds keep their own 2-unit margin. */
function tableFootprint(table: SeatingTable): SeatingFootprint | null {
  const { width, height } = tableDimensions(table);
  if (
    ![table.x, table.y, table.rotation, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0
  )
    return null;
  if (table.shape === "round") {
    return { kind: "circle", centre: { x: table.x, y: table.y }, radius: width / 2 + 1.5 };
  }
  return {
    kind: "rectangle",
    corners: rectangleCorners(table.x, table.y, width + 3, height + 3, table.rotation),
  };
}

function circleRectangleOverlap(
  circle: Extract<SeatingFootprint, { kind: "circle" }>,
  corners: readonly SeatingPoint[],
): boolean {
  const centreX = (corners[0].x + corners[2].x) / 2;
  const centreY = (corners[0].y + corners[2].y) / 2;
  const firstEdgeX = corners[1].x - corners[0].x;
  const firstEdgeY = corners[1].y - corners[0].y;
  const secondEdgeX = corners[3].x - corners[0].x;
  const secondEdgeY = corners[3].y - corners[0].y;
  const width = Math.hypot(firstEdgeX, firstEdgeY);
  const height = Math.hypot(secondEdgeX, secondEdgeY);
  const dx = circle.centre.x - centreX;
  const dy = circle.centre.y - centreY;
  const localX = (dx * firstEdgeX + dy * firstEdgeY) / width;
  const localY = (dx * secondEdgeX + dy * secondEdgeY) / height;
  const outsideX = Math.max(Math.abs(localX) - width / 2, 0);
  const outsideY = Math.max(Math.abs(localY) - height / 2, 0);
  return Math.hypot(outsideX, outsideY) + OVERLAP_TOLERANCE < circle.radius;
}

function footprintsOverlap(left: SeatingFootprint, right: SeatingFootprint): boolean {
  if (left.kind === "circle") {
    if (right.kind === "circle") {
      return (
        Math.hypot(left.centre.x - right.centre.x, left.centre.y - right.centre.y) +
          OVERLAP_TOLERANCE <
        left.radius + right.radius
      );
    }
    return circleRectangleOverlap(left, right.corners);
  }
  if (right.kind === "circle") return circleRectangleOverlap(right, left.corners);
  return polygonsOverlap(left.corners, right.corners);
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function pointInsideHall(hall: SeatingHall, x: number, y: number): boolean {
  const { width, height } = hallCanvasSize(hall);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (hall.shape === "rectangle") return x >= 0 && y >= 0 && x <= width && y <= height;
  const dx = (x - width / 2) / (width / 2);
  const dy = (y - height / 2) / (height / 2);
  return dx * dx + dy * dy <= 1 + 1e-10;
}

function boxInsideHall(hall: SeatingHall, x: number, y: number, halfX: number, halfY: number) {
  return (
    pointInsideHall(hall, x - halfX, y - halfY) &&
    pointInsideHall(hall, x + halfX, y - halfY) &&
    pointInsideHall(hall, x - halfX, y + halfY) &&
    pointInsideHall(hall, x + halfX, y + halfY)
  );
}

/** Physical SVG dimensions. Legacy drafts without dimensions keep their original appearance. */
export function tableDimensions(table: SeatingTable): { width: number; height: number } {
  const width =
    table.widthMeters === undefined
      ? table.shape === "rectangle"
        ? 130
        : 96
      : table.widthMeters * 50;
  const height =
    table.shape === "round"
      ? width
      : table.shape === "square"
        ? table.widthMeters === undefined
          ? 84
          : width
        : table.depthMeters === undefined
          ? 84
          : table.depthMeters * 50;
  return { width, height };
}

/** Bounds include the SVG stroke and rotation around each table's centre. */
export function tableHalfExtents(table: SeatingTable): { x: number; y: number } {
  const { width, height } = tableDimensions(table);
  if (table.shape === "round") return { x: width / 2 + 2, y: width / 2 + 2 };
  const halfWidth = width / 2 + 2;
  const halfHeight = height / 2 + 2;
  const radians = (table.rotation * Math.PI) / 180;
  const cosine = Math.abs(Math.cos(radians));
  const sine = Math.abs(Math.sin(radians));
  return {
    x: halfWidth * cosine + halfHeight * sine,
    y: halfWidth * sine + halfHeight * cosine,
  };
}

/** A hall resize keeps all placements, even those now outside its outline. */
export function seatingPrintBounds(plan: SeatingPlan) {
  const hall = hallCanvasSize(hallForPlan(plan));
  let left = 0,
    top = 0,
    right = hall.width,
    bottom = hall.height;
  function include(x: number, y: number) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  for (const table of plan.tables) {
    const half = tableHalfExtents(table);
    include(table.x - half.x, table.y - half.y);
    include(table.x + half.x, table.y + half.y);
  }
  for (const object of plan.objects) {
    const corners = rectangleCorners(
      object.x + object.width / 2,
      object.y + object.height / 2,
      object.width,
      object.height,
      object.rotation,
    );
    for (const point of corners) include(point.x, point.y);
  }
  // Leave space for strokes and labels at the edges of the drawing.
  const margin = 32;
  return {
    x: left - margin,
    y: top - margin,
    width: right - left + 2 * margin,
    height: bottom - top + 2 * margin,
  };
}

export function isTableInsideHall(table: SeatingTable, hall: SeatingHall = DEFAULT_HALL): boolean {
  if (
    (table.widthMeters !== undefined &&
      (!Number.isFinite(table.widthMeters) || table.widthMeters <= 0)) ||
    (table.depthMeters !== undefined &&
      (!Number.isFinite(table.depthMeters) || table.depthMeters <= 0))
  )
    return false;
  const half = tableHalfExtents(table);
  return Number.isFinite(table.rotation) && boxInsideHall(hall, table.x, table.y, half.x, half.y);
}

/** Resize without moving the table or touching assignments; boundary warnings remain visible. */
export function changeTableDimensions(
  plan: SeatingPlan,
  tableId: string,
  widthMeters: number,
  depthMeters = widthMeters,
): SeatingPlan {
  const table = plan.tables.find((item) => item.id === tableId);
  if (!table) throw new Error("השולחן לא נמצא");
  if (table.locked) throw new Error("השולחן נעול לעריכה");
  if (
    !Number.isFinite(widthMeters) ||
    widthMeters <= 0 ||
    !Number.isFinite(depthMeters) ||
    depthMeters <= 0
  )
    throw new Error("מידות השולחן חייבות להיות מספרים חיוביים");
  const next = {
    ...table,
    widthMeters,
    depthMeters: table.shape === "rectangle" ? depthMeters : widthMeters,
  };
  if (table.widthMeters === next.widthMeters && table.depthMeters === next.depthMeters) return plan;
  return { ...plan, tables: plan.tables.map((item) => (item.id === tableId ? next : item)) };
}

/** Optional draft details never alter geometry, capacity, or assignments. */
export function changeTableMetadata(
  plan: SeatingPlan,
  tableId: string,
  details: { zone: string; notes: string },
): SeatingPlan {
  const table = plan.tables.find((item) => item.id === tableId);
  if (!table) throw new Error("השולחן לא נמצא");
  if (table.locked) throw new Error("השולחן נעול לעריכה");
  if (typeof details.zone !== "string" || typeof details.notes !== "string")
    throw new Error("פרטי השולחן אינם תקינים");
  const zone = details.zone.trim() || undefined;
  const notes = details.notes.trim() || undefined;
  if (table.zone === zone && table.notes === notes) return plan;
  return {
    ...plan,
    tables: plan.tables.map((item) => (item.id === tableId ? { ...item, zone, notes } : item)),
  };
}

export function clampTablePosition(
  table: SeatingTable,
  x: number,
  y: number,
  hall: SeatingHall = DEFAULT_HALL,
) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(table.rotation)) {
    throw new Error("מיקום או סיבוב השולחן אינם תקינים");
  }
  const half = tableHalfExtents(table);
  const { width, height } = hallCanvasSize(hall);
  const centre = { x: width / 2, y: height / 2 };
  if (!isTableInsideHall({ ...table, ...centre }, hall)) {
    throw new Error("השולחן אינו נכנס למידות האולם. הגדילו את האולם או בחרו חלל אחר");
  }
  const bounded = {
    x: Math.max(half.x, Math.min(width - half.x, x)),
    y: Math.max(half.y, Math.min(height - half.y, y)),
  };
  if (hall.shape === "rectangle" || isTableInsideHall({ ...table, ...bounded }, hall))
    return bounded;
  let inside = 0;
  let outside = 1;
  for (let index = 0; index < 24; index += 1) {
    const fraction = (inside + outside) / 2;
    const candidate = {
      x: centre.x + (bounded.x - centre.x) * fraction,
      y: centre.y + (bounded.y - centre.y) * fraction,
    };
    if (isTableInsideHall({ ...table, ...candidate }, hall)) inside = fraction;
    else outside = fraction;
  }
  return {
    x: centre.x + (bounded.x - centre.x) * inside,
    y: centre.y + (bounded.y - centre.y) * inside,
  };
}

/** Snap when possible; hall bounds take priority near rectangular or oval edges. */
export function snapTablePosition(
  table: SeatingTable,
  x: number,
  y: number,
  hall: SeatingHall = DEFAULT_HALL,
  step = SEATING_GRID_STEP,
) {
  const bounded = clampTablePosition(table, x, y, hall);
  const snapped = snapHallPoint(bounded.x, bounded.y, step);
  return isTableInsideHall({ ...table, ...snapped }, hall) ? snapped : bounded;
}

/** Search vacant grid positions outward from the requested point; never move existing items. */
export function findVacantTablePosition(
  plan: SeatingPlan,
  table: SeatingTable,
  preferred: SeatingPoint,
  snap: boolean,
): SeatingPoint {
  if (plan.tables.some((item) => item.id === table.id)) throw new Error("השולחן כבר קיים בסקיצה");
  const hall = hallForPlan(plan);
  const bounded = clampTablePosition(table, preferred.x, preferred.y, hall);
  const obstacles: SeatingFootprint[] = [
    ...plan.tables.map(tableFootprint).filter((item): item is SeatingFootprint => item !== null),
    ...plan.objects
      .map(physicalObjectCorners)
      .filter((item): item is SeatingPoint[] => item !== null)
      .map((corners) => ({ kind: "rectangle" as const, corners })),
  ];
  const isVacant = (point: SeatingPoint) => {
    const placed = { ...table, ...point };
    if (!isTableInsideHall(placed, hall)) return false;
    const footprint = tableFootprint(placed);
    return footprint !== null && obstacles.every((item) => !footprintsOverlap(footprint, item));
  };

  if (!snap && isVacant(bounded)) return bounded;
  const anchor = snapHallPoint(bounded.x, bounded.y);
  const size = hallCanvasSize(hall);
  const step = SEATING_GRID_STEP;
  const maxRing = Math.ceil(
    Math.max(anchor.x, size.width - anchor.x, anchor.y, size.height - anchor.y) / step,
  );
  for (let ring = 0; ring <= maxRing; ring += 1) {
    for (let offset = -ring; offset <= ring; offset += 1) {
      const top = { x: anchor.x + offset * step, y: anchor.y - ring * step };
      if (isVacant(top)) return top;
      if (ring > 0) {
        const bottom = { x: top.x, y: anchor.y + ring * step };
        if (isVacant(bottom)) return bottom;
      }
    }
    for (let offset = -ring + 1; offset < ring; offset += 1) {
      const left = { x: anchor.x - ring * step, y: anchor.y + offset * step };
      if (isVacant(left)) return left;
      const right = { x: anchor.x + ring * step, y: left.y };
      if (isVacant(right)) return right;
    }
  }
  if (snap && isVacant(bounded)) return bounded;
  throw new Error("אין מקום פנוי מתאים לשולחן באולם. פנו מקום או הגדילו את האולם");
}

function isObjectInsideHall(object: HallObject, hall: SeatingHall): boolean {
  if (
    !Number.isFinite(object.width) ||
    !Number.isFinite(object.height) ||
    !Number.isFinite(object.rotation) ||
    object.width <= 0 ||
    object.height <= 0
  )
    return false;
  const radians = (object.rotation * Math.PI) / 180;
  const cosine = Math.abs(Math.cos(radians));
  const sine = Math.abs(Math.sin(radians));
  const halfWidth = object.width / 2 + 2;
  const halfHeight = object.height / 2 + 2;
  return boxInsideHall(
    hall,
    object.x + object.width / 2,
    object.y + object.height / 2,
    halfWidth * cosine + halfHeight * sine,
    halfWidth * sine + halfHeight * cosine,
  );
}

export type SeatingItemKey = `table:${string}` | `object:${string}`;
export type SeatingAlignment = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** Moves a selection as one unit, preserving its internal spacing and existing locks. */
export function translateSeatingItems(
  plan: SeatingPlan,
  keys: readonly SeatingItemKey[],
  dx: number,
  dy: number,
  snap = false,
): SeatingPlan {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error("מרחק ההזזה אינו תקין");
  if (dx === 0 && dy === 0) return plan;
  const selected = new Set(keys);
  const tablesToMove = plan.tables.filter(
    (item) => selected.has(`table:${item.id}`) && !item.locked,
  );
  const objectsToMove = plan.objects.filter(
    (item) => selected.has(`object:${item.id}`) && !item.locked,
  );
  const anchor = tablesToMove[0] ?? objectsToMove[0];
  if (!anchor) throw new Error("אין פריטים שאפשר להזיז בבחירה");
  if (snap) {
    const snapped = snapHallPoint(anchor.x + dx, anchor.y + dy);
    dx = dx === 0 ? 0 : snapped.x - anchor.x;
    dy = dy === 0 ? 0 : snapped.y - anchor.y;
  }
  if (dx === 0 && dy === 0) return plan;
  const tables = plan.tables.map((item) =>
    selected.has(`table:${item.id}`) && !item.locked
      ? { ...item, x: item.x + dx, y: item.y + dy }
      : item,
  );
  const objects = plan.objects.map((item) =>
    selected.has(`object:${item.id}`) && !item.locked
      ? { ...item, x: item.x + dx, y: item.y + dy }
      : item,
  );
  const hall = hallForPlan(plan);
  if (
    tables.some(
      (item) => selected.has(`table:${item.id}`) && !item.locked && !isTableInsideHall(item, hall),
    ) ||
    objects.some(
      (item) =>
        selected.has(`object:${item.id}`) && !item.locked && !isObjectInsideHall(item, hall),
    )
  )
    throw new Error("אי אפשר להזיז את הבחירה מחוץ לגבולות האולם. המיקומים לא השתנו");
  return { ...plan, tables, objects };
}

/** Aligns visible bounds in one atomic change. Locked items are excluded. */
export function alignSeatingItems(
  plan: SeatingPlan,
  keys: readonly SeatingItemKey[],
  alignment: SeatingAlignment,
  snap = false,
): SeatingPlan {
  const hall = hallForPlan(plan);
  const selected = new Set(keys);
  const movable = [
    ...plan.tables
      .filter((item) => selected.has(`table:${item.id}`) && !item.locked)
      .map((item) => {
        const half = tableHalfExtents(item);
        return { key: `table:${item.id}`, cx: item.x, cy: item.y, hx: half.x, hy: half.y };
      }),
    ...plan.objects
      .filter((item) => selected.has(`object:${item.id}`) && !item.locked)
      .map((item) => {
        const radians = (item.rotation * Math.PI) / 180;
        const cosine = Math.abs(Math.cos(radians));
        const sine = Math.abs(Math.sin(radians));
        const halfWidth = item.width / 2 + 2;
        const halfHeight = item.height / 2 + 2;
        return {
          key: `object:${item.id}`,
          cx: item.x + item.width / 2,
          cy: item.y + item.height / 2,
          hx: halfWidth * cosine + halfHeight * sine,
          hy: halfWidth * sine + halfHeight * cosine,
        };
      }),
  ];
  if (movable.length < 2) throw new Error("בחרו לפחות שני פריטים שאינם נעולים ליישור");
  const horizontal = alignment === "left" || alignment === "center" || alignment === "right";
  const start = Math.min(
    ...movable.map((item) => (horizontal ? item.cx - item.hx : item.cy - item.hy)),
  );
  const end = Math.max(
    ...movable.map((item) => (horizontal ? item.cx + item.hx : item.cy + item.hy)),
  );
  let line =
    alignment === "left" || alignment === "top"
      ? start
      : alignment === "right" || alignment === "bottom"
        ? end
        : (start + end) / 2;
  if (snap) line = Math.round(line / SEATING_GRID_STEP) * SEATING_GRID_STEP;
  const positions = new Map(
    movable.map((item) => {
      const centre =
        alignment === "left" || alignment === "top"
          ? line + (horizontal ? item.hx : item.hy)
          : alignment === "right" || alignment === "bottom"
            ? line - (horizontal ? item.hx : item.hy)
            : line;
      return [
        item.key,
        horizontal ? { x: centre, y: item.cy } : { x: item.cx, y: centre },
      ] as const;
    }),
  );
  const tables = plan.tables.map((item) => {
    const position = positions.get(`table:${item.id}`);
    return position ? { ...item, ...position } : item;
  });
  const objects = plan.objects.map((item) => {
    const position = positions.get(`object:${item.id}`);
    return position
      ? { ...item, x: position.x - item.width / 2, y: position.y - item.height / 2 }
      : item;
  });
  if (
    tables.some((item) => positions.has(`table:${item.id}`) && !isTableInsideHall(item, hall)) ||
    objects.some((item) => positions.has(`object:${item.id}`) && !isObjectInsideHall(item, hall))
  ) {
    throw new Error("אי אפשר ליישר את הבחירה בתוך גבולות האולם. המיקומים לא השתנו");
  }
  if (
    tables.every(
      (item, index) => item.x === plan.tables[index].x && item.y === plan.tables[index].y,
    ) &&
    objects.every(
      (item, index) => item.x === plan.objects[index].x && item.y === plan.objects[index].y,
    )
  )
    return plan;
  return { ...plan, tables, objects };
}

export function assessSeating(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
): SeatingWarning[] {
  const warnings: SeatingWarning[] = [];
  const hall = hallForPlan(plan);
  const guestSizes = new Map(guests.map((guest) => [guest.id, guest.groupSize]));
  const tableById = new Map(plan.tables.map((table) => [table.id, table]));
  const tableTotals = new Map<string, number>();
  const groupTotals = new Map<string, number>();
  const memberIds = new Set<string>();
  const seats = new Set<string>();
  for (const assignment of plan.assignments) {
    tableTotals.set(
      assignment.tableId,
      (tableTotals.get(assignment.tableId) ?? 0) + assignment.count,
    );
    groupTotals.set(
      assignment.guestId,
      (groupTotals.get(assignment.guestId) ?? 0) + assignment.count,
    );
    if (assignment.memberId) {
      if (memberIds.has(assignment.memberId))
        warnings.push({ kind: "duplicate_member", memberId: assignment.memberId });
      memberIds.add(assignment.memberId);
    }
    if (assignment.seatNumber !== null) {
      const assignedTable = tableById.get(assignment.tableId);
      if (
        assignedTable &&
        (!positiveInteger(assignment.seatNumber) || assignment.seatNumber > assignedTable.capacity)
      ) {
        warnings.push({
          kind: "invalid_seat",
          tableId: assignment.tableId,
          seatNumber: assignment.seatNumber,
        });
      }
      const key = `${assignment.tableId}:${assignment.seatNumber}`;
      if (seats.has(key))
        warnings.push({
          kind: "duplicate_seat",
          tableId: assignment.tableId,
          seatNumber: assignment.seatNumber,
        });
      seats.add(key);
    }
  }
  for (const table of plan.tables) {
    const excess = (tableTotals.get(table.id) ?? 0) - table.capacity;
    if (excess > 0) warnings.push({ kind: "over_capacity", tableId: table.id, excess });
    if (!isTableInsideHall(table, hall))
      warnings.push({ kind: "table_out_of_bounds", tableId: table.id });
  }
  for (const [guestId, assigned] of groupTotals) {
    const excess = assigned - (guestSizes.get(guestId) ?? 0);
    if (excess > 0) warnings.push({ kind: "group_over_assigned", guestId, excess });
  }
  for (const assignment of plan.assignments) {
    if (!assignment.memberId) continue;
    const guest = guests.find((item) => item.id === assignment.guestId);
    if (guest?.memberIds && !guest.memberIds.includes(assignment.memberId)) {
      warnings.push({ kind: "unknown_member", memberId: assignment.memberId });
    }
  }
  for (const object of plan.objects) {
    if (!isObjectInsideHall(object, hall)) {
      warnings.push({ kind: "object_out_of_bounds", objectId: object.id });
    }
  }
  const physicalObjects = plan.objects
    .map((object) => ({ id: object.id, corners: physicalObjectCorners(object) }))
    .filter(
      (object): object is { id: string; corners: { x: number; y: number }[] } =>
        object.corners !== null,
    );
  for (let left = 0; left < physicalObjects.length; left += 1) {
    for (let right = left + 1; right < physicalObjects.length; right += 1) {
      if (polygonsOverlap(physicalObjects[left].corners, physicalObjects[right].corners)) {
        warnings.push({
          kind: "objects_overlap",
          objectIds: [physicalObjects[left].id, physicalObjects[right].id],
        });
      }
    }
  }
  const tableFootprints = plan.tables
    .map((table) => ({ id: table.id, footprint: tableFootprint(table) }))
    .filter(
      (table): table is { id: string; footprint: SeatingFootprint } => table.footprint !== null,
    );
  for (let left = 0; left < tableFootprints.length; left += 1) {
    for (let right = left + 1; right < tableFootprints.length; right += 1) {
      if (footprintsOverlap(tableFootprints[left].footprint, tableFootprints[right].footprint)) {
        warnings.push({
          kind: "tables_overlap",
          tableIds: [tableFootprints[left].id, tableFootprints[right].id],
        });
      }
    }
    for (const object of physicalObjects) {
      if (
        footprintsOverlap(tableFootprints[left].footprint, {
          kind: "rectangle",
          corners: object.corners,
        })
      ) {
        warnings.push({
          kind: "table_object_overlap",
          tableId: tableFootprints[left].id,
          objectId: object.id,
        });
      }
    }
  }
  return warnings;
}

/** Pure local edit. Persistence and shared editing require the Wedding DB integration. */
export function addSeatingAssignment(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
  assignment: SeatingAssignment,
): SeatingPlan {
  if (plan.assignments.some((existing) => existing.id === assignment.id))
    throw new Error("מזהה שיבוץ כפול");
  if (!positiveInteger(assignment.count)) throw new Error("מספר המקומות חייב להיות חיובי ושלם");
  const guest = guests.find((item) => item.id === assignment.guestId);
  if (!guest || !positiveInteger(guest.groupSize)) throw new Error("קבוצת הזמנה לא תקינה");
  const table = plan.tables.find((item) => item.id === assignment.tableId);
  if (!table) throw new Error("השולחן לא נמצא");
  if (table.locked) throw new Error("השולחן נעול לעריכה");
  if (assignment.memberId && assignment.count !== 1) throw new Error("משתתף אישי תופס מקום אחד");
  if (assignment.memberId && !guest.memberIds?.includes(assignment.memberId)) {
    throw new Error("המשתתף אינו שייך לקבוצת ההזמנה או שהפירוט האישי אינו זמין");
  }
  if (
    assignment.memberId &&
    plan.assignments.some((item) => item.memberId === assignment.memberId)
  ) {
    throw new Error("המשתתף כבר שובץ");
  }
  if (assignment.seatNumber !== null) {
    if (
      assignment.count !== 1 ||
      !positiveInteger(assignment.seatNumber) ||
      assignment.seatNumber > table.capacity
    ) {
      throw new Error("מספר מושב לא תקין");
    }
    if (
      plan.assignments.some(
        (item) => item.tableId === table.id && item.seatNumber === assignment.seatNumber,
      )
    ) {
      throw new Error("המושב כבר תפוס");
    }
  }
  const groupAssigned = plan.assignments
    .filter((item) => item.guestId === guest.id)
    .reduce((sum, item) => sum + item.count, 0);
  if (groupAssigned + assignment.count > guest.groupSize)
    throw new Error("כמות המשובצים חורגת מגודל הקבוצה");
  const tableOccupied = plan.assignments
    .filter((item) => item.tableId === table.id)
    .reduce((sum, item) => sum + item.count, 0);
  if (tableOccupied + assignment.count > table.capacity) throw new Error("אין מספיק מקומות בשולחן");
  return { ...plan, assignments: [...plan.assignments, assignment] };
}

/** Release part of an unnamed allotment, or move it as a single undoable edit. */
export function splitSeatingAssignment(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
  assignmentId: string,
  count: number,
  destination: { tableId: string; id: string } | null,
): SeatingPlan {
  const source = plan.assignments.find((row) => row.id === assignmentId);
  if (!source || source.memberId !== null || source.seatNumber !== null)
    throw new Error("אפשר לפצל רק מקומות ללא שיבוץ אישי או מספר מושב.");
  const table = plan.tables.find((item) => item.id === source.tableId);
  if (!table) throw new Error("שולחן המקור לא נמצא.");
  if (table.locked) throw new Error("שולחן המקור נעול לעריכה.");
  if (!guests.some((guest) => guest.id === source.guestId))
    throw new Error("קבוצת ההזמנה אינה זמינה.");
  if (!positiveInteger(source.count) || !positiveInteger(count) || count >= source.count)
    throw new Error("בחרו מספר שלם של מקומות והשאירו לפחות מקום אחד בשיבוץ הנוכחי.");
  if (destination?.tableId === table.id) throw new Error("בחרו שולחן אחר להעברה.");
  const reduced = {
    ...plan,
    assignments: plan.assignments.map((row) =>
      row === source ? { ...row, count: row.count - count } : row,
    ),
  };
  // A release can repair a layout after the group or table shrank. Moves must
  // still pass the usual group size, destination lock and capacity checks.
  if (!destination) return reduced;
  return addSeatingAssignment(reduced, guests, {
    ...source,
    id: destination.id,
    tableId: destination.tableId,
    count,
  });
}

/** Name one already-counted place, or return it to its group without freeing the seat. */
export function setSeatingAssignmentMember(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
  assignmentId: string,
  memberId: string | null,
  newId: () => string,
): SeatingPlan {
  const source = plan.assignments.find((row) => row.id === assignmentId);
  if (!source || !positiveInteger(source.count)) throw new Error("השיבוץ אינו זמין.");
  if (memberId === null) {
    if (!source.memberId || source.count !== 1) throw new Error("למקום הזה אין שיוך אישי.");
  } else if (!memberId || source.memberId !== null) {
    throw new Error("בחרו משתתף ומקום ללא שיוך אישי.");
  }
  return editSeatingPlace(plan, guests, source, { memberId }, newId);
}

/** Number one existing place, even if the family has no individual member records. */
export function setSeatingAssignmentNumber(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
  assignmentId: string,
  seatNumber: number | null,
  newId: () => string,
): SeatingPlan {
  const source = plan.assignments.find((row) => row.id === assignmentId);
  if (!source || !positiveInteger(source.count)) throw new Error("השיבוץ אינו זמין.");
  if (seatNumber === source.seatNumber) return plan;
  return editSeatingPlace(plan, guests, source, { seatNumber }, newId);
}

function editSeatingPlace(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[],
  source: SeatingAssignment,
  change: { memberId: string | null } | { seatNumber: number | null },
  newId: () => string,
): SeatingPlan {
  // Validate against the plan with exactly this place taken out. The caller
  // commits only the final plan, so a full table needs no temporary vacancy.
  const split = source.count > 1;
  const reduced = split
    ? splitSeatingAssignment(plan, guests, source.id, 1, null)
    : { ...plan, assignments: plan.assignments.filter((row) => row !== source) };
  return addSeatingAssignment(reduced, guests, {
    ...source,
    id: split ? newId() : source.id,
    ...change,
    count: 1,
  });
}

/** A capacity reduction keeps assignments and lets the UI show a warning. */
export function changeTableCapacity(
  plan: SeatingPlan,
  tableId: string,
  capacity: number,
  sides?: SeatsBySide | null,
): SeatingPlan {
  if (!positiveInteger(capacity)) throw new Error("קיבולת השולחן חייבת להיות חיובית ושלמה");
  const table = plan.tables.find((t) => t.id === tableId);
  if (!table) throw new Error("השולחן לא נמצא");
  if (table.locked) throw new Error("השולחן נעול לעריכה");
  const distribution = sides === undefined ? table.seatsBySide : sides;
  if (
    distribution !== null &&
    distribution !== undefined &&
    (table.shape !== "rectangle" || !isSeatDistribution(distribution, capacity))
  )
    throw new Error("חלוקת המושבים אינה תואמת לשולחן");
  const next = { ...table, capacity };
  if (distribution) next.seatsBySide = distribution;
  else delete next.seatsBySide;
  return {
    ...plan,
    tables: plan.tables.map((row) => (row === table ? next : row)),
  };
}
