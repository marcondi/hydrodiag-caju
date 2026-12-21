// Shape annotations on a folha (drawing sheet), shared by the two
// viewer paths: the in-app route (FolhaViewer, React) and the
// standalone blob: tab (plain DOM wired from the diagnosis tab in App).
//
// A shape is stored in IMAGE pixel coordinates — (x1, y1) is where the
// drag started on the drawing itself, (x2, y2) where it ended — never
// in screen coordinates. The viewers render the shapes in an SVG
// overlay whose viewBox is the image's natural size, sitting on top of
// the image inside the same pan/zoom transform, so a marking stays
// glued to the drawing while the operator pans and zooms. "Salvar como
// foto" redraws the same shapes on a canvas at the image's full
// resolution (the stored folha is 1350px wide) and downloads the PNG.
// Since rodada 2 (item 5) the shapes themselves are ALSO persisted on
// the server per session/document/page (document_page_annotations),
// so leaving the viewer no longer loses the work; the photo export
// remains just an export.
//
// Kinds: "ellipse" (the drag defines the bounding box), "rect" (the
// drag defines the corners) and "arrow" (the drag defines start → end,
// arrowhead at the end). Outline only, no fill (the arrowhead is
// filled so it reads at a glance). A fourth kind, "text", is a written
// note ("verificar fusível") placed by a click instead of a drag:
// (x1, y1) is the top-left of its box in image coordinates and `text`
// carries the words; it renders in the chosen colour over a
// semi-transparent dark backing so it stays readable on top of the
// drawing's lines, and it follows the folha under pan/zoom and into
// the exported photo exactly like the shapes.

export type AnnotTool = "move" | "ellipse" | "rect" | "arrow" | "text";
export type AnnotShapeKind = "ellipse" | "rect" | "arrow" | "text";

export type AnnotShape = {
  kind: AnnotShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  // The note's words — only for kind "text".
  text?: string;
};

// Longest note the text tool accepts (the viewers' inputs carry the
// same limit, so page and behaviour agree).
export const ANNOT_TEXT_MAX = 80;

// Persistence bounds (rodada 2, item 5): markings are saved on the
// server per session/document/page. These caps are the contract both
// viewers and the save action enforce — a page never carries more
// shapes than this, and coordinates stay inside a generous image box
// (the stored folha render is 1350px wide; field photos can be
// larger, never this large).
export const ANNOT_MAX_SHAPES = 200;
export const ANNOT_COORD_MAX = 20000;

const ANNOT_KINDS: readonly string[] = ["ellipse", "rect", "arrow", "text"];
const ANNOT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// Validates an unknown value as a shapes list (server payload, stored
// JSON). Returns a clean copy, or null when anything is off — a
// corrupt row must degrade to "no markings on this page", never break
// the folha. Extra fields are dropped; a text note keeps its words
// (trimmed, capped), other kinds never carry text.
export function sanitizeAnnotShapes(value: unknown): AnnotShape[] | null {
  if (!Array.isArray(value) || value.length > ANNOT_MAX_SHAPES) return null;
  const out: AnnotShape[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const s = item as Record<string, unknown>;
    if (typeof s.kind !== "string" || !ANNOT_KINDS.includes(s.kind)) {
      return null;
    }
    const coords = [s.x1, s.y1, s.x2, s.y2];
    for (const c of coords) {
      if (
        typeof c !== "number" ||
        !Number.isFinite(c) ||
        c < -ANNOT_COORD_MAX ||
        c > ANNOT_COORD_MAX
      ) {
        return null;
      }
    }
    if (typeof s.color !== "string" || !ANNOT_COLOR_RE.test(s.color)) {
      return null;
    }
    const shape: AnnotShape = {
      kind: s.kind as AnnotShapeKind,
      x1: s.x1 as number,
      y1: s.y1 as number,
      x2: s.x2 as number,
      y2: s.y2 as number,
      color: s.color,
    };
    if (shape.kind === "text") {
      if (typeof s.text !== "string") return null;
      const text = s.text.trim().slice(0, ANNOT_TEXT_MAX);
      if (!text) continue;
      shape.text = text;
    }
    out.push(shape);
  }
  return out;
}

// Per-page save queue (conserto da corrida, validação da rodada 2,
// item 5): the ONE path both viewers use to persist markings.
//
// The defect it replaces: each viewer kept a SINGLE pending save with
// a 500 ms debounce. Marking page A, switching to B and marking B
// before A's debounce fired overwrote A's pending save — A's marking
// stayed in the local map and the badge but could never reach the
// server if the operator left without revisiting A. The same hole
// existed before the initial load returned: dirty pages were recorded
// in a set, but only the CURRENT page was scheduled when the load
// finished.
//
// Contract:
//   - pending saves live in a map BY PAGE; scheduling B never cancels
//     or overwrites A's pending save (each page has its own timer);
//   - flush() discharges every pending page at once (navigation and
//     leaving the viewer call it, so no debounce window is lost);
//   - saves of the SAME page are serialized in schedule order, so a
//     slow earlier request can never land after — and overwrite — a
//     newer state of that page;
//   - the anti-erase lock lives HERE, not in each viewer: nothing is
//     dispatched before finishLoad() (scheduling earlier only records
//     the page as dirty-before-load, with its latest shapes), a failed
//     load (failLoad) keeps that lock shut, and finishLoad() then
//     schedules EVERY dirty page, not just the one on screen;
//   - cancelAll() drops pending/dirty saves (Limpar tudo) and
//     whenIdle() lets the caller wait for already-dispatched saves to
//     land before clearing, so a save in flight cannot resurrect
//     markings the operator just erased;
//   - cancelPage(page) drops ONE page's pending save (resíduo da
//     validação do conserto da corrida): drawing and then undoing /
//     clearing within the debounce window returns the page to the
//     last saved state, so the intermediate pending save must die —
//     otherwise its timer fires, the server stores the erased
//     marking, the badge shows zero pages and the marking resurrects
//     on reopen. syncAnnotationPageState below is the ONE guard both
//     viewers run on every state change, so screen and server agree
//     in every sequence (draw→undo, draw→clear, second shape→undo,
//     draw→undo→draw again, and undo while a save is in flight).
export type AnnotSaveFn = (page: number, shapes: AnnotShape[]) => Promise<void>;

export type AnnotationSaveQueueOptions = {
  // Debounce per page before a scheduled save is dispatched.
  delayMs?: number;
  onSaving?: () => void;
  onSaved?: (page: number, shapes: AnnotShape[]) => void;
  onError?: (page: number, error: unknown) => void;
  // A page's pending save was dropped by cancelPage (the page went
  // back to the last saved state): lets the viewer leave the
  // "Guardando…" state instead of showing it forever.
  onCancel?: (page: number) => void;
};

export class AnnotationSaveQueue {
  private readonly save: AnnotSaveFn;
  private readonly delayMs: number;
  private readonly onSaving?: () => void;
  private readonly onSaved?: (page: number, shapes: AnnotShape[]) => void;
  private readonly onError?: (page: number, error: unknown) => void;
  private readonly onCancel?: (page: number) => void;
  private loaded = false;
  private readonly dirtyBeforeLoad = new Map<number, AnnotShape[]>();
  private readonly pending = new Map<number, AnnotShape[]>();
  private readonly timers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();
  // Tail of each page's dispatch chain (serialization per page).
  private readonly chains = new Map<number, Promise<void>>();

  constructor(save: AnnotSaveFn, options: AnnotationSaveQueueOptions = {}) {
    this.save = save;
    this.delayMs = options.delayMs ?? 500;
    this.onSaving = options.onSaving;
    this.onSaved = options.onSaved;
    this.onError = options.onError;
    this.onCancel = options.onCancel;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  // Pages marked before the load returned (latest shapes each).
  dirtyPages(): number[] {
    return [...this.dirtyBeforeLoad.keys()];
  }

  isDirtyBeforeLoad(page: number): boolean {
    return this.dirtyBeforeLoad.has(page);
  }

  // Pages with a save scheduled but not yet dispatched.
  pendingPages(): number[] {
    return [...this.pending.keys()];
  }

  hasPending(page: number): boolean {
    return this.pending.has(page);
  }

  // True while a dispatched save of this page has not landed yet.
  // Such a save cannot be recalled — a newer state must queue behind
  // it (the per-page chain keeps the order) instead of cancelling.
  isInFlight(page: number): boolean {
    return this.chains.has(page);
  }

  // True when nothing is scheduled and no save is in flight.
  isIdle(): boolean {
    return this.pending.size === 0 && this.chains.size === 0;
  }

  // Records the live state of a page while the initial load has not
  // returned yet. A page only becomes dirty once it actually carries
  // markings (an untouched empty page must never overwrite what the
  // server holds); once dirty, every later state is kept — including
  // an emptied list, so clearing your own pre-load markings is what
  // gets saved, not the stale snapshot from when you drew them.
  noteBeforeLoad(page: number, shapes: AnnotShape[]): void {
    if (this.loaded) return;
    if (shapes.length > 0 || this.dirtyBeforeLoad.has(page)) {
      this.dirtyBeforeLoad.set(page, [...shapes]);
    }
  }

  // Schedules `shapes` as page's state to persist. Before the load
  // returns this only records the page as dirty (anti-erase lock);
  // after it, the save joins the per-page pending map — scheduling
  // another page never disturbs this one.
  schedule(page: number, shapes: AnnotShape[]): void {
    if (!this.loaded) {
      this.noteBeforeLoad(page, shapes);
      return;
    }
    this.pending.set(page, [...shapes]);
    this.onSaving?.();
    const old = this.timers.get(page);
    if (old != null) clearTimeout(old);
    this.timers.set(
      page,
      setTimeout(() => {
        this.timers.delete(page);
        void this.flushPage(page);
      }, this.delayMs),
    );
  }

  // The initial load returned: the lock opens and EVERY page marked
  // before it is scheduled for saving — not just the current one.
  finishLoad(): void {
    this.loaded = true;
    const dirty = [...this.dirtyBeforeLoad.entries()];
    this.dirtyBeforeLoad.clear();
    for (const [page, shapes] of dirty) {
      this.schedule(page, shapes);
    }
  }

  // The initial load failed: the lock stays shut — nothing is saved
  // over the unknown server state. Dirty pages are KEPT, so a later
  // successful retry (finishLoad) still saves all of them.
  failLoad(): void {
    this.loaded = false;
  }

  // Dispatches one page's pending save now (no debounce wait).
  flushPage(page: number): Promise<void> {
    const timer = this.timers.get(page);
    if (timer != null) {
      clearTimeout(timer);
      this.timers.delete(page);
    }
    const shapes = this.pending.get(page);
    if (!shapes) return this.chains.get(page) ?? Promise.resolve();
    this.pending.delete(page);
    const prev = this.chains.get(page) ?? Promise.resolve();
    let failure: { error: unknown } | null = null;
    const run: Promise<void> = prev
      .then(() => this.save(page, shapes))
      .catch((error: unknown) => {
        failure = { error };
      })
      .finally(() => {
        if (this.chains.get(page) === run) this.chains.delete(page);
        // Notify only after this dispatch leaves the chain, so a
        // listener asking isIdle() sees the true state (a newer
        // pending save of any page still counts as saving).
        if (failure) this.onError?.(page, failure.error);
        else this.onSaved?.(page, shapes);
      });
    this.chains.set(page, run);
    return run;
  }

  // Dispatches EVERY pending page now — navigation and leaving the
  // viewer call this, so no page's debounce window is ever lost.
  flush(): Promise<void> {
    const pages = [...this.pending.keys()];
    return Promise.all(pages.map((page) => this.flushPage(page))).then(
      () => undefined,
    );
  }

  // Drops ONE page's pending save without dispatching it — the page
  // returned to the last saved state within the debounce window
  // (draw→undo / draw→clear), so the intermediate state must never
  // reach the server. Other pages' pendings are untouched. A save
  // already dispatched cannot be recalled here; the caller queues
  // the final state behind it instead (syncAnnotationPageState).
  // Returns true when a pending save was actually dropped.
  cancelPage(page: number): boolean {
    const timer = this.timers.get(page);
    if (timer != null) {
      clearTimeout(timer);
      this.timers.delete(page);
    }
    const dropped = this.pending.delete(page);
    if (dropped) this.onCancel?.(page);
    return dropped;
  }

  // Drops every scheduled/dirty save without dispatching (Limpar
  // tudo). Already-dispatched saves cannot be recalled; await
  // whenIdle() before clearing on the server so they land first.
  cancelAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.dirtyBeforeLoad.clear();
  }

  // Resolves when every dispatched save has settled.
  whenIdle(): Promise<void> {
    return Promise.all([...this.chains.values()]).then(() => undefined);
  }
}

// The ONE persistence guard both viewers run whenever a page's live
// shapes change (and again on the navigation/leave flush): it makes
// the server end up holding exactly what the screen shows.
//
//   - before the initial load returns: only record the page as
//     dirty-before-load (anti-erase lock — nothing is dispatched);
//   - state differs from the last saved one: schedule it;
//   - state is back to the last saved one (draw→undo / draw→clear /
//     second shape→undo inside the debounce window): CANCEL the
//     page's pending intermediate save, or its timer would store the
//     erased marking and it would resurrect on reopen while the
//     badge shows zero pages (the resíduo this fixes);
//   - same return-to-saved, but a save of the page is already in
//     flight and cannot be recalled: schedule the final state behind
//     it — the per-page chain lands them in order, so the server
//     still ends with the screen's state.
//
// `lastSavedJson` is the viewer's record of what the server holds
// for the page (JSON of the shapes, undefined when the page has no
// saved row — an empty page with no row is already "saved").
export function syncAnnotationPageState(
  queue: AnnotationSaveQueue,
  page: number,
  shapes: AnnotShape[],
  lastSavedJson: string | undefined,
  loaded: boolean,
): void {
  if (!loaded) {
    queue.noteBeforeLoad(page, shapes);
    return;
  }
  const equalsSaved =
    lastSavedJson === JSON.stringify(shapes) ||
    (shapes.length === 0 && lastSavedJson === undefined);
  if (!equalsSaved) {
    queue.schedule(page, [...shapes]);
  } else if (queue.isInFlight(page)) {
    queue.schedule(page, [...shapes]);
  } else {
    queue.cancelPage(page);
  }
}

// Undo history depth (operator request 2026-12-09: "Ctrl+Z para
// desfazer as 10 últimas alterações"): each viewer keeps a stack of
// snapshots of the shapes list, one per committed change — a shape
// drawn, a note added/edited/removed, a drag dropped, a Limpar — and
// Ctrl+Z (or the Desfazer button) restores the newest snapshot. The
// stack holds at most this many snapshots; older changes fall off.
export const ANNOT_UNDO_LIMIT = 10;

// Pushes `current` (the shapes list as it is BEFORE a change) onto
// the undo stack, dropping the oldest snapshots beyond the limit.
export function pushUndoSnapshot(
  stack: AnnotShape[][],
  current: AnnotShape[],
): AnnotShape[][] {
  const next = [...stack, current];
  return next.length > ANNOT_UNDO_LIMIT
    ? next.slice(next.length - ANNOT_UNDO_LIMIT)
    : next;
}

export const ANNOT_COLORS: { id: string; label: string; value: string }[] = [
  { id: "vermelho", label: "Vermelho", value: "#e62e2e" },
  { id: "amarelo", label: "Amarelo", value: "#f5b301" },
  { id: "azul", label: "Azul", value: "#2f7bff" },
  { id: "verde", label: "Verde", value: "#1fb574" },
];

export const DEFAULT_ANNOT_COLOR = "#e62e2e";

// Stroke width in image pixels: ~3px on the 1350px folha render,
// scaled proportionally for images of another size.
export function annotStrokeWidth(naturalWidth: number): number {
  return Math.max(2, naturalWidth / 450);
}

// A drag shorter than this (in image pixels) is a stray click, not a
// marking — the shape is discarded instead of leaving a dot behind.
// A text note is meaningful when it has any non-blank words.
export function shapeIsMeaningful(
  shape: AnnotShape,
  naturalWidth: number,
): boolean {
  if (shape.kind === "text") {
    return (shape.text ?? "").trim().length > 0;
  }
  const min = Math.max(6, naturalWidth * 0.005);
  return (
    Math.abs(shape.x2 - shape.x1) > min ||
    Math.abs(shape.y2 - shape.y1) > min
  );
}

// Font size of a text note, in image pixels: ~20px on the 1350px
// folha render — large enough to read next to the drawing's own
// labels, and proportional to the image, so the note scales with the
// folha under zoom exactly like the drawing itself.
export function annotTextFontSize(naturalWidth: number): number {
  return Math.max(12, (naturalWidth * 20) / 1350);
}

// Box geometry of a text note whose top-left corner is (x1, y1): the
// semi-transparent backing rectangle. The width is ESTIMATED from the
// character count (average glyph advance of a bold sans ≈ 0.58 × font
// size) — the SVG overlay and the hit test share this estimate, while
// the canvas export measures the real glyphs, so the photo's backing
// hugs the words exactly.
export function textBoxGeom(
  text: string,
  naturalWidth: number,
): { fontSize: number; padX: number; padY: number; w: number; h: number } {
  const fontSize = annotTextFontSize(naturalWidth);
  const padX = fontSize * 0.45;
  const padY = fontSize * 0.3;
  const textW = Math.max(1, text.length) * fontSize * 0.58;
  return {
    fontSize,
    padX,
    padY,
    w: textW + padX * 2,
    h: fontSize * 1.25 + padY * 2,
  };
}

// Index of the topmost text note whose box contains the image point
// (x, y), or -1 — the hit test behind drag-to-move and
// double-click-to-edit. The box is padded on every side by ~45% of
// the font size: the rendered backing width is only an ESTIMATE of
// the glyphs (the real bold letters can run wider), and a press that
// lands a few pixels off the backing must still grab the note — a
// missed grab silently degrades into a sheet pan (clamped to nothing
// at the fit zoom), which is exactly what "the note does not drag"
// looks like to the operator.
export function textShapeIndexAt(
  shapes: AnnotShape[],
  x: number,
  y: number,
  naturalWidth: number,
): number {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (!s || s.kind !== "text") continue;
    const g = textBoxGeom(s.text ?? "", naturalWidth);
    const pad = g.fontSize * 0.45;
    if (
      x >= s.x1 - pad &&
      x <= s.x1 + g.w + pad &&
      y >= s.y1 - pad &&
      y <= s.y1 + g.h + pad
    ) {
      return i;
    }
  }
  return -1;
}

// Clamps a text note's top-left corner so the whole box stays on the
// folha — the bound applied while the Mover tool drags a placed note
// along the sheet (the note follows the pointer but never leaves the
// drawing).
export function clampTextTopLeft(
  text: string,
  x: number,
  y: number,
  naturalWidth: number,
  naturalHeight: number,
): { x: number; y: number } {
  const g = textBoxGeom(text, naturalWidth);
  return {
    x: Math.min(Math.max(0, x), Math.max(0, naturalWidth - g.w)),
    y: Math.min(Math.max(0, y), Math.max(0, naturalHeight - g.h)),
  };
}

// Index of the topmost DRAWN shape (ellipse, rect or arrow) whose
// geometry contains the image point (x, y), or -1 — the hit test
// behind drag-to-move for the shapes, the counterpart of
// textShapeIndexAt for the text notes. The shapes are outline-only,
// but the grab area is their whole figure (a press inside a circle
// or rectangle grabs it, exactly like a press inside a text box
// grabs the note), padded on every side so a press a few pixels off
// the stroke still catches the shape instead of silently degrading
// into a sheet pan or a new drawing.
export function shapeIndexAt(
  shapes: AnnotShape[],
  x: number,
  y: number,
  naturalWidth: number,
): number {
  const pad = Math.max(annotStrokeWidth(naturalWidth) * 2.5, naturalWidth * 0.01);
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (!s || s.kind === "text") continue;
    if (s.kind === "rect") {
      const r = rectGeom(s);
      if (
        x >= r.x - pad &&
        x <= r.x + r.w + pad &&
        y >= r.y - pad &&
        y <= r.y + r.h + pad
      ) {
        return i;
      }
      continue;
    }
    if (s.kind === "ellipse") {
      const e = ellipseGeom(s);
      const nx = (x - e.cx) / Math.max(e.rx + pad, pad);
      const ny = (y - e.cy) / Math.max(e.ry + pad, pad);
      if (nx * nx + ny * ny <= 1) return i;
      continue;
    }
    // Arrow: distance from the point to the shaft segment.
    const dx = s.x2 - s.x1;
    const dy = s.y2 - s.y1;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq > 0
        ? Math.min(1, Math.max(0, ((x - s.x1) * dx + (y - s.y1) * dy) / lenSq))
        : 0;
    const px = s.x1 + t * dx;
    const py = s.y1 + t * dy;
    if (Math.hypot(x - px, y - py) <= pad) return i;
  }
  return -1;
}

// Clamps a translation (dx, dy) of a drawn shape so the shape's
// whole bounding box stays on the folha — the bound applied while a
// placed shape is dragged along the sheet (the shape follows the
// pointer but never leaves the drawing), the counterpart of
// clampTextTopLeft for the text notes.
export function clampShapeDelta(
  shape: AnnotShape,
  dx: number,
  dy: number,
  naturalWidth: number,
  naturalHeight: number,
): { dx: number; dy: number } {
  const minX = Math.min(shape.x1, shape.x2);
  const maxX = Math.max(shape.x1, shape.x2);
  const minY = Math.min(shape.y1, shape.y2);
  const maxY = Math.max(shape.y1, shape.y2);
  return {
    dx: Math.min(Math.max(dx, -minX), Math.max(0, naturalWidth - maxX)),
    dy: Math.min(Math.max(dy, -minY), Math.max(0, naturalHeight - maxY)),
  };
}

export function rectGeom(shape: AnnotShape): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  return {
    x: Math.min(shape.x1, shape.x2),
    y: Math.min(shape.y1, shape.y2),
    w: Math.abs(shape.x2 - shape.x1),
    h: Math.abs(shape.y2 - shape.y1),
  };
}

export function ellipseGeom(shape: AnnotShape): {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
} {
  const r = rectGeom(shape);
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, rx: r.w / 2, ry: r.h / 2 };
}

// The two wing tips of the arrowhead at (x2, y2), pointing along the
// drag direction.
export function arrowHead(
  shape: AnnotShape,
  naturalWidth: number,
): { lx: number; ly: number; rx: number; ry: number } {
  const angle = Math.atan2(shape.y2 - shape.y1, shape.x2 - shape.x1);
  const len = Math.max(12, naturalWidth * 0.024);
  const spread = 0.45; // ~26°
  return {
    lx: shape.x2 - len * Math.cos(angle - spread),
    ly: shape.y2 - len * Math.sin(angle - spread),
    rx: shape.x2 - len * Math.cos(angle + spread),
    ry: shape.y2 - len * Math.sin(angle + spread),
  };
}

// Resize handles of a drawn shape (operator request 2026-12-09:
// "adicione a função redimensionar objeto, tanto pro círculo quanto
// retângulo e seta"). A placed shape is SELECTED by pressing on it
// (the same press that starts its drag); while selected it shows
// handles the operator drags to resize it in place: the four bbox
// corners for ellipse/rect, the two endpoints for an arrow (dragging
// an endpoint moves just that end, so an arrow can be re-aimed as
// well as lengthened). Text notes are not resizable — their size
// follows the words. The resize rewrites the shape's corners in
// image coordinates exactly like a move drag does, and the whole
// gesture is ONE undo step (the viewers snapshot at the grab and
// push on the drop, via their drag-undo path).
export type ShapeHandleId = "nw" | "ne" | "sw" | "se" | "start" | "end";

// The handle anchor points of a drawn shape, in image coordinates.
export function shapeHandles(
  shape: AnnotShape,
): { id: ShapeHandleId; x: number; y: number }[] {
  if (shape.kind === "text") return [];
  if (shape.kind === "arrow") {
    return [
      { id: "start", x: shape.x1, y: shape.y1 },
      { id: "end", x: shape.x2, y: shape.y2 },
    ];
  }
  const r = rectGeom(shape);
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "ne", x: r.x + r.w, y: r.y },
    { id: "sw", x: r.x, y: r.y + r.h },
    { id: "se", x: r.x + r.w, y: r.y + r.h },
  ];
}

// The handle of `shape` nearest to the image point (x, y) within
// `tol` image pixels, or null — the hit test behind the resize
// grab. The viewers pass a tolerance sized for a finger (~26 screen
// px converted to image pixels at the current zoom), so the grab
// works even though the drawn handle square is smaller.
export function shapeHandleAt(
  shape: AnnotShape,
  x: number,
  y: number,
  tol: number,
): ShapeHandleId | null {
  let best: ShapeHandleId | null = null;
  let bestDist = tol;
  for (const h of shapeHandles(shape)) {
    const d = Math.hypot(x - h.x, y - h.y);
    if (d <= bestDist) {
      best = h.id;
      bestDist = d;
    }
  }
  return best;
}

// The shape that results from dragging `handle` of `orig` to the
// image point (px, py): bbox corners move only their own side (the
// opposite side stays put), an arrow endpoint moves alone. The
// result is clamped to the folha and to a minimum size — a resize
// can shrink a shape but never flip it inside-out or collapse it
// to nothing, and never pushes it off the drawing.
export function resizedShape(
  orig: AnnotShape,
  handle: ShapeHandleId,
  px: number,
  py: number,
  naturalWidth: number,
  naturalHeight: number,
): AnnotShape {
  const minSize = Math.max(8, naturalWidth * 0.008);
  const cx = Math.min(Math.max(px, 0), naturalWidth);
  const cy = Math.min(Math.max(py, 0), naturalHeight);
  if (orig.kind === "arrow") {
    const fromStart = handle === "start";
    const fx = fromStart ? orig.x2 : orig.x1;
    const fy = fromStart ? orig.y2 : orig.y1;
    let nx = cx;
    let ny = cy;
    const dx = nx - fx;
    const dy = ny - fy;
    const len = Math.hypot(dx, dy);
    if (len < minSize) {
      // Keep a minimum shaft: stop the endpoint at minSize from the
      // fixed end, along the drag direction (or the arrow's own
      // direction when the pointer sits exactly on the fixed end).
      const ox = (fromStart ? orig.x1 : orig.x2) - fx;
      const oy = (fromStart ? orig.y1 : orig.y2) - fy;
      const olen = Math.hypot(ox, oy);
      const ux = len > 0 ? dx / len : olen > 0 ? ox / olen : 1;
      const uy = len > 0 ? dy / len : olen > 0 ? oy / olen : 0;
      nx = fx + ux * minSize;
      ny = fy + uy * minSize;
    }
    return fromStart
      ? { ...orig, x1: nx, y1: ny }
      : { ...orig, x2: nx, y2: ny };
  }
  if (orig.kind === "text") return orig;
  const r = rectGeom(orig);
  let minX = r.x;
  let maxX = r.x + r.w;
  let minY = r.y;
  let maxY = r.y + r.h;
  if (handle === "nw" || handle === "sw") {
    minX = Math.min(cx, maxX - minSize);
  }
  if (handle === "ne" || handle === "se") {
    maxX = Math.max(cx, minX + minSize);
  }
  if (handle === "nw" || handle === "ne") {
    minY = Math.min(cy, maxY - minSize);
  }
  if (handle === "sw" || handle === "se") {
    maxY = Math.max(cy, minY + minSize);
  }
  return { ...orig, x1: minX, y1: minY, x2: maxX, y2: maxY };
}

// The selection overlay of the standalone folha tab: a dashed
// bounding box around the selected shape plus a filled square on
// each resize handle. `handleSize` is in image pixels — the caller
// sizes it from the current display scale so the squares stay a
// constant, grabbable size on screen at any zoom.
export function createSelectionOverlay(
  doc: Document,
  shape: AnnotShape,
  naturalWidth: number,
  handleSize: number,
): SVGElement {
  const g = doc.createElementNS(SVG_NS, "g");
  const r = rectGeom(shape);
  const pad = handleSize * 0.35;
  const box = doc.createElementNS(SVG_NS, "rect");
  box.setAttribute("x", String(r.x - pad));
  box.setAttribute("y", String(r.y - pad));
  box.setAttribute("width", String(r.w + pad * 2));
  box.setAttribute("height", String(r.h + pad * 2));
  box.setAttribute("fill", "none");
  box.setAttribute("stroke", "#22d3ee");
  box.setAttribute("stroke-width", String(Math.max(1.5, naturalWidth / 700)));
  box.setAttribute("stroke-dasharray", `${handleSize * 0.55} ${handleSize * 0.35}`);
  g.appendChild(box);
  for (const h of shapeHandles(shape)) {
    const sq = doc.createElementNS(SVG_NS, "rect");
    sq.setAttribute("x", String(h.x - handleSize / 2));
    sq.setAttribute("y", String(h.y - handleSize / 2));
    sq.setAttribute("width", String(handleSize));
    sq.setAttribute("height", String(handleSize));
    sq.setAttribute("fill", "#22d3ee");
    sq.setAttribute("stroke", "#062830");
    sq.setAttribute("stroke-width", String(handleSize * 0.14));
    g.appendChild(sq);
  }
  return g;
}

export function drawShapeOnCanvas(
  ctx: CanvasRenderingContext2D,
  shape: AnnotShape,
  naturalWidth: number,
): void {
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = annotStrokeWidth(naturalWidth);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (shape.kind === "text") {
    const label = (shape.text ?? "").trim();
    if (!label) return;
    const g = textBoxGeom(label, naturalWidth);
    ctx.font = `700 ${g.fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    // The backing hugs the MEASURED words here (the overlay estimates
    // the same box from the character count).
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(10, 15, 20, 0.55)";
    ctx.fillRect(shape.x1, shape.y1, tw + g.padX * 2, g.h);
    ctx.fillStyle = shape.color;
    ctx.textBaseline = "top";
    ctx.fillText(label, shape.x1 + g.padX, shape.y1 + g.padY);
    return;
  }
  if (shape.kind === "rect") {
    const r = rectGeom(shape);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    return;
  }
  if (shape.kind === "ellipse") {
    const e = ellipseGeom(shape);
    ctx.beginPath();
    ctx.ellipse(e.cx, e.cy, e.rx, e.ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }
  const head = arrowHead(shape, naturalWidth);
  ctx.beginPath();
  ctx.moveTo(shape.x1, shape.y1);
  ctx.lineTo(shape.x2, shape.y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(shape.x2, shape.y2);
  ctx.lineTo(head.lx, head.ly);
  ctx.lineTo(head.rx, head.ry);
  ctx.closePath();
  ctx.fill();
}

const SVG_NS = "http://www.w3.org/2000/svg";

// Builds the SVG element of one shape inside `doc` — used by the
// standalone folha tab, whose document is written by the diagnosis tab
// and has no framework to render for it. (The in-app viewer renders
// the same geometry declaratively in React.)
export function createSvgShape(
  doc: Document,
  shape: AnnotShape,
  naturalWidth: number,
): SVGElement {
  const sw = annotStrokeWidth(naturalWidth);
  if (shape.kind === "text") {
    const label = shape.text ?? "";
    const g = textBoxGeom(label, naturalWidth);
    const grp = doc.createElementNS(SVG_NS, "g");
    const bg = doc.createElementNS(SVG_NS, "rect");
    bg.setAttribute("x", String(shape.x1));
    bg.setAttribute("y", String(shape.y1));
    bg.setAttribute("width", String(g.w));
    bg.setAttribute("height", String(g.h));
    bg.setAttribute("rx", String(g.fontSize * 0.2));
    bg.setAttribute("fill", "rgba(10, 15, 20, 0.55)");
    grp.appendChild(bg);
    const t = doc.createElementNS(SVG_NS, "text");
    t.setAttribute("x", String(shape.x1 + g.padX));
    t.setAttribute("y", String(shape.y1 + g.padY));
    t.setAttribute("fill", shape.color);
    t.setAttribute("font-size", String(g.fontSize));
    t.setAttribute("font-weight", "700");
    t.setAttribute(
      "font-family",
      'system-ui, -apple-system, "Segoe UI", sans-serif',
    );
    t.setAttribute("dominant-baseline", "hanging");
    t.textContent = label;
    grp.appendChild(t);
    return grp;
  }
  if (shape.kind === "rect") {
    const r = rectGeom(shape);
    const el = doc.createElementNS(SVG_NS, "rect");
    el.setAttribute("x", String(r.x));
    el.setAttribute("y", String(r.y));
    el.setAttribute("width", String(r.w));
    el.setAttribute("height", String(r.h));
    el.setAttribute("fill", "none");
    el.setAttribute("stroke", shape.color);
    el.setAttribute("stroke-width", String(sw));
    return el;
  }
  if (shape.kind === "ellipse") {
    const e = ellipseGeom(shape);
    const el = doc.createElementNS(SVG_NS, "ellipse");
    el.setAttribute("cx", String(e.cx));
    el.setAttribute("cy", String(e.cy));
    el.setAttribute("rx", String(e.rx));
    el.setAttribute("ry", String(e.ry));
    el.setAttribute("fill", "none");
    el.setAttribute("stroke", shape.color);
    el.setAttribute("stroke-width", String(sw));
    return el;
  }
  const head = arrowHead(shape, naturalWidth);
  const g = doc.createElementNS(SVG_NS, "g");
  const line = doc.createElementNS(SVG_NS, "line");
  line.setAttribute("x1", String(shape.x1));
  line.setAttribute("y1", String(shape.y1));
  line.setAttribute("x2", String(shape.x2));
  line.setAttribute("y2", String(shape.y2));
  line.setAttribute("stroke", shape.color);
  line.setAttribute("stroke-width", String(sw));
  line.setAttribute("stroke-linecap", "round");
  g.appendChild(line);
  const tip = doc.createElementNS(SVG_NS, "polygon");
  tip.setAttribute(
    "points",
    `${shape.x2},${shape.y2} ${head.lx},${head.ly} ${head.rx},${head.ry}`,
  );
  tip.setAttribute("fill", shape.color);
  g.appendChild(tip);
  return g;
}

// "Salvar como foto": draws the folha image at its full natural
// resolution with every shape on top and downloads the result as a
// PNG in the browser. Client-only — nothing is uploaded or stored.
export async function exportAnnotatedPng(
  imageSrc: string,
  shapes: AnnotShape[],
  filename: string,
): Promise<void> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Não foi possível ler a imagem da folha."));
    img.src = imageSrc;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas não disponível neste navegador.");
  ctx.drawImage(img, 0, 0);
  for (const shape of shapes) {
    drawShapeOnCanvas(ctx, shape, img.naturalWidth);
  }
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, "image/png");
  });
  if (!blob) throw new Error("Não foi possível gerar a foto.");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// The folha image with its markings drawn on top, as JPEG base64 —
// the export PDF (rodada 3, item 7) embeds this so a marked folha
// travels WITH its markings, and the offline copy (item 9) stores
// the folha exactly as consulted. With no shapes the original image
// is returned untouched (no re-encode, no quality loss).
export async function renderAnnotatedJpegBase64(
  dataBase64: string,
  shapes: AnnotShape[],
): Promise<string> {
  if (shapes.length === 0) return dataBase64;
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () =>
      reject(new Error("Não foi possível ler a imagem da folha."));
    img.src = `data:image/jpeg;base64,${dataBase64}`;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas não disponível neste navegador.");
  ctx.drawImage(img, 0, 0);
  for (const shape of shapes) {
    drawShapeOnCanvas(ctx, shape, img.naturalWidth);
  }
  return canvas.toDataURL("image/jpeg", 0.88).split(",")[1] ?? dataBase64;
}
