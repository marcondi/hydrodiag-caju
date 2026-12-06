// Client-side drawing processing.
//
// PDFs are rasterized page by page with pdf.js (worker inlined as text and
// loaded from a Blob URL) into JPEG page images the diagnostic model can
// read. Field photos (JPG/PNG) are downscaled onto a white background the
// same way. Original file bytes never leave the browser — only the page
// images are sent to the analyze action.

import * as pdfjsLib from "pdfjs-dist";
import workerCode from "pdfjs-dist/build/pdf.worker.min.mjs" with {
type: "text"
};

let workerReady = false;
function ensureWorker() {
  if (workerReady) return;
  const blob = new Blob([workerCode], { type: "text/javascript" });
  pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
  workerReady = true;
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

export const MAX_PAGES_PER_PDF = 12;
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
  return t.toDataURL("image/jpeg", 0.6);
}

async function processPdf(file: File): Promise<ProcessedFile> {
  ensureWorker();
  const data = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const total = pdf.numPages;
  const count = Math.min(total, MAX_PAGES_PER_PDF);
  const pages: PageImage[] = [];
  for (let i = 1; i <= count; i++) {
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

export async function processFile(file: File): Promise<ProcessedFile> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    return processPdf(file);
  }
  return processPhoto(file);
}
