// Render the same redacted, RTL print sheet as the browser print path.
// Rasterize one page at a time so Hebrew shaping stays with the browser and no
// font, original photo metadata, private URL or guest record goes into the file.
function pageFile(width: number, height: number, canvas: HTMLCanvasElement, images: Blob[]) {
  const chunks: Blob[] = [];
  const offsets: number[] = [];
  let size = 0;
  function write(...parts: BlobPart[]) {
    const block = new Blob(parts);
    chunks.push(block);
    size += block.size;
  }
  function object(...parts: BlobPart[]) {
    offsets.push(size);
    write(offsets.length + " 0 obj\n", ...parts, "\nendobj\n");
  }

  write("%PDF-1.4\n%", new Uint8Array([226, 227, 207, 211]), "\n");
  object("<< /Type /Catalog /Pages 2 0 R >>");
  const pages = images.map((_, i) => 3 + i * 3 + " 0 R").join(" ");
  object("<< /Type /Pages /Count " + images.length + " /Kids [" + pages + "] >>");
  const box = width + " " + height;
  const paint = "q\n" + width + " 0 0 " + height + " 0 0 cm\n/PageImage Do\nQ\n";
  for (const jpeg of images) {
    const page = offsets.length + 1;
    object(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + box + "]",
      " /Resources << /XObject << /PageImage " + (page + 1) + " 0 R >> >>",
      " /Contents " + (page + 2) + " 0 R >>",
    );
    object(
      "<< /Type /XObject /Subtype /Image /Width " + canvas.width + " /Height " + canvas.height,
      " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.size,
      " >>\nstream\n",
      jpeg,
      "\nendstream",
    );
    object("<< /Length " + paint.length + " >>\nstream\n", paint, "endstream");
  }
  const xref = size;
  const count = offsets.length + 1;
  write("xref\n0 " + count + "\n0000000000 65535 f \n");
  for (const position of offsets) write(String(position).padStart(10, "0") + " 00000 n \n");
  write("trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
  return new Blob(chunks, { type: "application/pdf" });
}

type Pen = CanvasRenderingContext2D;

async function drawHall(
  ctx: Pen,
  original: SVGSVGElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const svg = original.cloneNode(true) as SVGSVGElement;
  const frame = svg.viewBox.baseVal;
  const ratio = Math.min(width / frame.width, height / frame.height);
  const w = frame.width * ratio;
  const h = frame.height * ratio;
  const left = x + (width - w) / 2;
  const top = y + (height - h) / 2;
  // The print component only uses object URLs for verified local/downloaded photos.
  // Standalone SVG images cannot load those URLs. Paint the clipped photo first.
  const photo = svg.querySelector("image");
  if (photo) {
    const img = new Image();
    if (!photo.href.baseVal.startsWith("blob:")) throw Error("Invalid seating image");
    img.src = photo.href.baseVal;
    await img.decode();
    ctx.save();
    ctx.translate(left - frame.x * ratio, top - frame.y * ratio);
    ctx.scale(ratio, ratio);
    const rect = svg.querySelector<SVGRectElement>("clipPath rect");
    const ellipse = svg.querySelector<SVGEllipseElement>("clipPath ellipse");
    ctx.beginPath();
    if (rect) ctx.rect(0, 0, rect.width.baseVal.value, rect.height.baseVal.value);
    else if (ellipse)
      ctx.ellipse(
        ellipse.cx.baseVal.value,
        ellipse.cy.baseVal.value,
        ellipse.rx.baseVal.value,
        ellipse.ry.baseVal.value,
        0,
        0,
        2 * Math.PI,
      );
    else throw Error("Missing hall boundary");
    ctx.clip();
    ctx.globalAlpha = Number(photo.getAttribute("opacity"));
    ctx.drawImage(
      img,
      photo.x.baseVal.value,
      photo.y.baseVal.value,
      photo.width.baseVal.value,
      photo.height.baseVal.value,
    );
    ctx.restore();
    photo.remove();
  }
  const scale = ctx.getTransform().a;
  svg.setAttribute("width", String(Math.ceil(w * scale)));
  svg.setAttribute("height", String(Math.ceil(h * scale)));
  const image = new Image();
  image.src =
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await image.decode();
  ctx.drawImage(image, left, top, w, h);
}

// Preserve mixed RTL and LTR runs such as table occupancy, dates and seat ranges.
function label(node: Node) {
  const copy = node.cloneNode(true) as Element;
  for (const run of copy.querySelectorAll('bdi[dir="ltr"]'))
    run.textContent = "\u2066" + run.textContent + "\u2069";
  for (const run of copy.querySelectorAll('bdi[dir="rtl"]'))
    run.textContent = run.textContent?.replaceAll(" ", "\u00a0") ?? "";
  return copy.textContent?.trim() ?? "";
}

const ink = "#172f35";
const muted = "#475969";
const teal = "#175954";
const margin = 28;

export async function seatingPdf(
  sheet: HTMLElement,
  paper: "A4" | "A3",
  orientation: "landscape" | "portrait",
) {
  const side = paper === "A3" ? [297, 420] : [210, 297];
  if (orientation === "landscape") side.reverse();
  const [width, height] = side.map((mm) => Math.round(((mm * 72) / 25.4) * 100) / 100);
  const area = width - margin * 2;
  const right = width - margin;
  const bottom = height - margin - 12;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * 3);
  canvas.height = Math.round(height * 3);
  const pen = canvas.getContext("2d", { alpha: false });
  if (!pen) throw Error("Canvas unavailable");
  const ctx = pen;
  ctx.scale(canvas.width / width, canvas.height / height);
  ctx.direction = "rtl";
  ctx.textAlign = "right";
  const pages: Blob[] = [];

  function font(points: number, bold = false) {
    ctx.font = (bold ? "bold " : "") + points + "px Arial, sans-serif";
  }
  function wrap(value: string, space: number) {
    const rows: string[] = [];
    let line = "";
    for (const word of value.split(/[ \t\n\r]+/u)) {
      const candidate = line ? line + " " + word : word;
      if (ctx.measureText(candidate).width <= space) {
        line = candidate;
        continue;
      }
      if (line) rows.push(line);
      line = "";
      for (const char of word) {
        if (ctx.measureText(line + char).width > space) {
          rows.push(line);
          line = "";
        }
        line += char;
      }
    }
    if (line) rows.push(line);
    return rows;
  }
  function text(value: string, x: number, y: number, points: number, color: string, bold = false) {
    font(points, bold);
    ctx.fillStyle = color;
    ctx.fillText(value, x, y + points);
  }
  function rule(y: number, color: string) {
    ctx.fillStyle = color;
    ctx.fillRect(margin, y, area, 0.8);
  }
  function heading(section: Element) {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, width, height);
    let y = margin - 5;
    for (const [name, points, color, bold] of [
      ["title", 17, ink, true],
      ["meta", 10, muted, false],
      ["totals", 11, teal, true],
    ] as const) {
      const el = section.querySelector(".seating-print-" + name);
      if (!el) throw Error("Incomplete print sheet");
      font(points, bold);
      for (const line of wrap(label(el), area)) {
        text(line, right, y, points, color, bold);
        y += points + 4;
      }
    }
    rule(y + 3, teal);
    return y + 12;
  }
  async function finish(note: string) {
    rule(bottom + 4, "#bfd4d0");
    text(note, right, bottom + 9, 9, muted);
    ctx.textAlign = "left";
    text("עמוד " + (pages.length + 1), margin, bottom + 9, 9, teal, true);
    ctx.textAlign = "right";
    const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.95));
    if (!jpeg || jpeg.type !== "image/jpeg") throw Error("Page rendering failed");
    pages.push(jpeg);
  }

  try {
    const map = sheet.querySelector(".seating-print-map-page");
    if (map) {
      let y = heading(map);
      const board = map.querySelector<SVGSVGElement>(".seating-print-board");
      const notes = map.querySelectorAll(".seating-print-note");
      if (!board || notes.length !== 2) throw Error("Missing board");
      text(label(notes[0]), right, y, 9, muted);
      y += 16;
      const legend = map.querySelector(".seating-print-table-legend");
      const columns = Math.floor(area / 175);
      const col = area / columns;
      font(10);
      const keys = Array.from(map.querySelectorAll(".seating-print-table-legend li"), (item) => {
        const title = item.cloneNode(true) as Element;
        const sides = title.querySelector("p");
        sides?.remove();
        return [...wrap(label(title), col - 9), ...(sides ? wrap(label(sides), col - 9) : [])];
      });
      const rows = [];
      for (let i = 0; i < keys.length; i += columns) {
        const cells = keys.slice(i, i + columns);
        rows.push({ cells, height: Math.max(...cells.map((cell) => cell.length)) * 13 + 3 });
      }
      const keyHeight = rows.reduce((sum, row) => sum + row.height, 0) + 18;
      const inline = legend && keyHeight <= (bottom - y) * 0.28;
      const boardHeight = bottom - y - 27 - (inline ? keyHeight : 0);
      await drawHall(ctx, board, margin, y, area, boardHeight);
      y += boardHeight + 7;
      let x = right;
      for (const entry of map.querySelectorAll(".seating-print-occupancy-legend span")) {
        const circle = entry.querySelector("circle");
        ctx.beginPath();
        ctx.arc(x - 5, y + 6, 4, 0, Math.PI * 2);
        ctx.fillStyle = circle?.getAttribute("fill") ?? "white";
        ctx.fill();
        ctx.strokeStyle = circle?.getAttribute("stroke") ?? teal;
        ctx.stroke();
        text(label(entry), x - 14, y, 10, ink);
        x -= ctx.measureText(label(entry)).width + 34;
      }
      y += 20;
      const note = label(notes[1]);
      if (legend) {
        const title = label(legend.querySelector("h2")!);
        for (const [index, row] of rows.entries()) {
          if (!index || y + row.height > bottom) {
            if (index || !inline) {
              await finish(note);
              y = heading(map);
            }
            text(title, right, y, 11, teal, true);
            y += 18;
          }
          row.cells.forEach((lines, c) =>
            lines.forEach((value, n) =>
              text(value, right - c * col, y + n * 13, 10, n ? muted : ink),
            ),
          );
          y += row.height;
        }
      }
      await finish(note);
    }

    const list = sheet.querySelector(".seating-print-list-page");
    if (list) {
      const note = label(list.querySelector(".seating-print-note")!);
      const columns = Math.max(2, Math.floor(area / 310));
      const col = (area + 12) / columns;
      const inner = col - 32;
      let start = heading(list);
      let y = start;
      let x = right;
      const nextColumn = async () => {
        x -= col;
        if (x < margin + col - 13) {
          await finish(note);
          start = heading(list);
          x = right;
        }
        y = start;
      };
      const cards = list.querySelectorAll(".seating-print-table");
      if (!cards.length) text(label(list.querySelector(":scope > p")!), x, y, 11, muted);
      for (const card of cards) {
        font(12, true);
        const title = wrap(label(card.querySelector("h3")!), inner);
        font(10);
        const details = Array.from(card.querySelectorAll("p")).flatMap((p) =>
          wrap(label(p), inner),
        );
        const head = title.length * 16 + details.length * 13 + 15;
        font(11);
        const people = Array.from(card.querySelectorAll("li"), (row) => ({
          place: label(row.querySelector(".seating-print-place")!),
          names: wrap(label(row.querySelector("bdi")!), inner - 68),
        }));
        const total = people.reduce((sum, row) => sum + row.names.length * 15 + 4, head);
        if (y > start && y + total > bottom) await nextColumn();
        function cardHeader() {
          ctx.fillStyle = "#e8f4f1";
          ctx.fillRect(x - inner - 20, y, inner + 20, head - 4);
          y += 4;
          for (const line of title) {
            text(line, x - 10, y, 12, teal, true);
            y += 16;
          }
          for (const line of details) {
            text(line, x - 10, y, 10, muted);
            y += 13;
          }
          y += 11;
        }
        cardHeader();
        for (const row of people) {
          if (y + row.names.length * 15 + 4 > bottom) {
            await nextColumn();
            cardHeader();
          }
          text(row.place, x - 10, y, 10, teal, true);
          for (const line of row.names) {
            text(line, x - 78, y, 11, ink);
            y += 15;
          }
          y += 4;
        }
        y += 10;
      }
      const objects = list.querySelector(".seating-print-objects");
      if (objects) {
        font(10);
        for (const line of wrap(label(objects), inner)) {
          if (y + 14 > bottom) await nextColumn();
          text(line, x - 10, y, 10, muted);
          y += 14;
        }
      }
      await finish(note);
    }
    if (!pages.length) throw Error("Missing print content");
    return pageFile(width, height, canvas, pages);
  } finally {
    canvas.width = canvas.height = 1;
  }
}
