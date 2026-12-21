// Client-side drawing processing.
//
// PDFs are rasterized page by page with pdf.js into JPEG page images the
// diagnostic model can read. Field photos (JPG/PNG) are downscaled onto a
// white background the same way. Original file bytes never leave the
// browser — only the page images are sent to the analyze action.
//
// HOW THE PDF ENGINE IS LOADED (third iteration — read before changing):
// pdf.js normally runs its parser in a Web Worker. Two ways of starting
// that worker were tried here and BOTH fail inside the Muse Spaces
// sandboxed iframe, which is how this app is always displayed:
//   1. worker file served from a URL / real Worker — the worker never
//      signals "ready" from the sandboxed frame, pdf.js gives up on it;
//   2. worker code inlined as text and pointed to via a Blob URL
//      (workerSrc = blob:...) — the real Worker fails as in (1), and
//      pdf.js's fallback ("fake worker") then loads the code with a
//      dynamic import() of the blob: URL, which the Muse Spaces runtime
//      rejects outright: "[__tunnel] dynamic import() of 'blob:null/…'
//      is not supported in Muse Spaces" — the exact error the operator
//      kept hitting even on a perfectly valid caderno.
// The supported escape hatch is built into pdf.js itself: if the worker
// module has already been evaluated in the page, it registers
// `globalThis.pdfjsWorker = { WorkerMessageHandler }`, and PDFWorker
// checks that global FIRST (see #mainThreadWorkerMessageHandler in
// pdf.mjs) and runs the parser on the main thread through a LoopbackPort
// — no Worker construction, no blob:, no dynamic import(). So the worker
// module is statically imported below and the global is guaranteed.
// Parsing a CAD caderno on the main thread briefly blocks the UI; the app
// already shows a processing state for the whole upload, and only the
// first MAX_PAGES_PER_PDF pages are parsed/rendered.
//
// The LEGACY pdf.js build is still used on purpose: the modern build of
// pdfjs-dist 6.x calls Map.prototype.getOrInsert / getOrInsertComputed
// (TC39 upsert, Chrome 145+) and Promise.withResolvers with NO polyfill,
// so on any older browser the parser dies mid-parse. The legacy build is
// Mozilla's own compatibility build: same API, polyfills bundled. The
// shims below additionally cover the main thread in case a future pdf.js
// bump reintroduces an un-polyfilled call there — they matter even more
// now that the parser itself runs on the main thread.

import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.min.mjs";

// Register the parser on the main thread (see header). Evaluating the
// worker module already assigns globalThis.pdfjsWorker; assign it again
// from the imported binding so registration survives any bundler
// module-wrapping, and so the import is never tree-shaken away.
const pdfjsGlobal = globalThis as unknown as {
  pdfjsWorker?: { WorkerMessageHandler: unknown };
};
if (!pdfjsGlobal.pdfjsWorker?.WorkerMessageHandler) {
  pdfjsGlobal.pdfjsWorker = { WorkerMessageHandler };
}

// --- Compatibility shims (run before any pdf.js call) ----------------------
type ShimTarget = Record<string, unknown>;
const mapProto = Map.prototype as unknown as ShimTarget;
if (typeof mapProto.getOrInsert !== "function") {
  mapProto.getOrInsert = function (key: unknown, defaultValue: unknown) {
    const self = this as unknown as Map<unknown, unknown>;
    if (self.has(key)) return self.get(key);
    self.set(key, defaultValue);
    return defaultValue;
  };
}
if (typeof mapProto.getOrInsertComputed !== "function") {
  mapProto.getOrInsertComputed = function (
    key: unknown,
    callback: (k: unknown) => unknown,
  ) {
    const self = this as unknown as Map<unknown, unknown>;
    if (self.has(key)) return self.get(key);
    const value = callback(key);
    self.set(key, value);
    return value;
  };
}
const weakMapProto = WeakMap.prototype as unknown as ShimTarget;
if (typeof weakMapProto.getOrInsertComputed !== "function") {
  weakMapProto.getOrInsertComputed = function (
    key: object,
    callback: (k: object) => unknown,
  ) {
    const self = this as unknown as WeakMap<object, unknown>;
    if (self.has(key)) return self.get(key);
    const value = callback(key);
    self.set(key, value);
    return value;
  };
}
const promiseShim = Promise as unknown as ShimTarget;
if (typeof promiseShim.withResolvers !== "function") {
  promiseShim.withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

/**
 * Turns a file-processing failure into a specific, honest PT-BR message.
 * The previous behaviour swallowed the real error and always blamed the
 * file ("corrompido ou protegido por senha"), which hid a browser/pdf.js
 * incompatibility for weeks. Known pdf.js failures get their exact cause;
 * anything else surfaces the technical detail so it can be reported.
 */
export function describeFileError(error: unknown, fileName: string): string {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  const text = `${name} ${message}`;
  if (/password/i.test(text)) {
    return `“${fileName}” está protegido por senha. Envie a versão sem senha do caderno.`;
  }
  if (/invalid pdf|InvalidPDF/i.test(text)) {
    return `“${fileName}” não é um PDF válido (arquivo corrompido ou incompleto). Exporte o caderno novamente e tente outra vez.`;
  }
  if (/worker|fake worker/i.test(text)) {
    return `O leitor de PDF não conseguiu iniciar neste navegador. Recarregue a página e tente novamente. (Detalhe: ${message})`;
  }
  if (/canvas/i.test(text)) {
    return `Não foi possível desenhar as páginas de “${fileName}” neste navegador. Tente em outro navegador ou envie fotos das folhas. (Detalhe: ${message})`;
  }
  return `Não foi possível ler “${fileName}”. Detalhe técnico: ${message || name || "erro desconhecido"}`;
}

export interface PageImage {
  dataBase64: string;
  mimeType: "image/jpeg";
  caption: string;
  thumb: string;
}

export interface ProcessedFile {
  name: string;
  kind: "pdf" | "image";
  /** Total pages in the original file (PDF) or 1 for a photo. */
  pageCount: number;
  /** Pages actually rendered and sent for analysis (capped). */
  pages: PageImage[];
  truncated: boolean;
}

// Full-caderno coverage (operator requirement, 2026-12-07): the diagnosis
// must be based on the ENTIRE caderno, never on its first pages only — a
// 12-page cap once produced an imprecise diagnosis on a 100-page caderno.
// 200 pages covers real PCH/UHE cadernos with headroom; the staged reader
// (2 pages per inference call, findings consolidated in batches) is what
// makes reading this many pages feasible without hitting time limits.
export const MAX_PAGES_PER_PDF = 200;
// 1350px on the long edge keeps small diagram text legible while cutting the
// per-page vision cost versus 1500px — part of the timeout fix: smaller
// pages + at most 2 pages per inference call + telegraphic findings keep
// every call comfortably fast, with margin under the inference time limit.
const MAX_EDGE = 1350;

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): string {
  return canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? "";
}

function makeThumb(source: HTMLCanvasElement): string {
  const scale = 120 / Math.max(source.width, source.height);
  const t = document.createElement("canvas");
  t.width = Math.max(1, Math.round(source.width * scale));
  t.height = Math.max(1, Math.round(source.height * scale));
  const ctx = t.getContext("2d");
  if (ctx) ctx.drawImage(source, 0, 0, t.width, t.height);
  // Raw base64 ONLY, like canvasToJpeg: the page grid renders
  // `data:image/jpeg;base64,${thumb}` — returning the full data URL here
  // produced a doubled prefix and every thumbnail rendered broken.
  return t.toDataURL("image/jpeg", 0.6).split(",")[1] ?? "";
}

async function processPdf(
  file: File,
  onProgress?: (page: number, total: number) => void,
): Promise<ProcessedFile> {
  const data = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const total = pdf.numPages;
  const count = Math.min(total, MAX_PAGES_PER_PDF);
  const pages: PageImage[] = [];
  for (let i = 1; i <= count; i++) {
    onProgress?.(i, count);
    const page = await pdf.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2.2, MAX_EDGE / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas indisponível neste navegador.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    pages.push({
      dataBase64: canvasToJpeg(canvas, 0.72),
      mimeType: "image/jpeg",
      caption: `${file.name} — página ${i} de ${total}`,
      thumb: makeThumb(canvas),
    });
  }
  return {
    name: file.name,
    kind: "pdf",
    pageCount: total,
    pages,
    truncated: total > count,
  };
}

async function processPhoto(file: File): Promise<ProcessedFile> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Não foi possível ler a imagem."));
      img.src = url;
    });
    const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas indisponível neste navegador.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return {
      name: file.name,
      kind: "image",
      pageCount: 1,
      pages: [
        {
          dataBase64: canvasToJpeg(canvas, 0.82),
          mimeType: "image/jpeg",
          caption: `${file.name} — foto de campo`,
          thumb: makeThumb(canvas),
        },
      ],
      truncated: false,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function isSupportedFile(file: File): boolean {
  if (
    file.type === "application/pdf" ||
    file.type === "image/jpeg" ||
    file.type === "image/png"
  ) {
    return true;
  }
  // Some browsers report an empty type for picked files; fall back to name.
  return /\.(pdf|jpe?g|png)$/i.test(file.name);
}

export async function processFile(
  file: File,
  onProgress?: (page: number, total: number) => void,
): Promise<ProcessedFile> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    return processPdf(file, onProgress);
  }
  return processPhoto(file);
}
