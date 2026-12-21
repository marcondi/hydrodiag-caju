// Privileged (host-side) handlers for HydroDiag AI — the ONLY part of this
// artifact that runs outside the action sandbox, because it needs host
// binaries and a writable temp area:
//
//   convertPdfPages — renders PDF pages to JPEG with Poppler's pdftoppm
//     (plus a small thumbnail render per page). This is the server-side
//     half of the BACKGROUND reading pipeline: once the browser has
//     uploaded a caderno's bytes, the server converts pages on its own,
//     so conversion + reading keep running after the operator leaves the
//     page. The PDF bytes are cached on disk under the system temp dir
//     keyed by file_key: the first call for a document carries the bytes
//     (pdf_base64) and writes the cache file; later calls omit them. If
//     the cache file is gone (host restarted), the handler throws the
//     "não encontrado" error and the calling action re-sends the bytes
//     from the database, where they are stored durably in chunks.
//
//   convertImageFile — downscales a field photo (JPG/PNG) to the same
//     1350px JPEG the browser pipeline produces, with GraphicsMagick.
//
//   appendFileChunk — receives a document's bytes in SMALL slices
//     (~512 KB of base64 per call) and assembles the converter's cache
//     file from them. This exists because re-sending a whole caderno
//     (8 MB PDF ≈ 11 MB of base64) inside ONE privileged call kept
//     dying with ECONNRESET (2026-12-08 for document 14; again
//     2026-12-21 for the 130-page UNIFILAR GERADORES, whose reading was
//     saved but whose folha links all failed with "falha de
//     comunicação"): the transport does not carry payloads that large,
//     so the bytes now cross in slices the size of the upload chunks
//     the browser already uses. Each upload writes to its own part
//     file (upload_id) and the last slice renames it onto the cache
//     path, so two drivers uploading the same document at once can
//     never interleave into a corrupt cache file.
//
// Rendering parameters mirror the browser pipeline (client/src/pdf.ts):
// 1350px on the long edge for the reading image, 120px thumbnails.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const execFileAsync = promisify(execFile);

export const privileged = definePrivilegedContracts({
  appendFileChunk: {
    request: z.object({
      file_key: z.string().min(1).max(120),
      upload_id: z.string().min(1).max(80),
      chunk_index: z.number().int().min(0).max(999),
      total_chunks: z.number().int().min(1).max(1000),
      // One slice of the file's base64. Capped well below the size
      // that resets the privileged transport (a whole 8 MB caderno in
      // one call — see the header note).
      data_base64: z.string().min(1).max(800_000),
    }),
    response: z.object({
      received_chunks: z.number(),
      complete: z.boolean(),
    }),
    timeoutMs: 60_000,
  },
  convertPdfPages: {
    request: z.object({
      file_key: z.string().min(1).max(120),
      // Small PDFs only: a whole caderno in one call resets the
      // transport (ECONNRESET) — large files arrive via
      // appendFileChunk slices instead.
      pdf_base64: z.string().max(2_000_000).optional(),
      pages: z.array(z.number().int().min(1).max(500)).min(1).max(4),
    }),
    response: z.object({
      pages: z.array(
        z.object({
          page: z.number(),
          data_base64: z.string(),
          thumb_base64: z.string(),
        }),
      ),
    }),
    timeoutMs: 120_000,
  },
  convertImageFile: {
    request: z.object({
      // Either the photo's bytes inline (small photos only — the same
      // transport limit as convertPdfPages) or the file_key of a
      // cache file assembled by appendFileChunk slices.
      data_base64: z.string().min(1).max(2_000_000).optional(),
      file_key: z.string().min(1).max(120).optional(),
    }),
    response: z.object({
      data_base64: z.string(),
      thumb_base64: z.string(),
    }),
    timeoutMs: 60_000,
  },
});

const CACHE_DIR = join(tmpdir(), "hydrodiag-pdf-cache");
const MAX_EDGE = 1350;
const THUMB_EDGE = 120;

function cachePathFor(fileKey: string): string {
  const safe = fileKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(CACHE_DIR, `${safe}.bin`);
}

function partPathFor(fileKey: string, uploadId: string): string {
  const safeKey = fileKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeUpload = uploadId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(CACHE_DIR, `${safeKey}.${safeUpload}.part`);
}

async function renderPage(
  pdfPath: string,
  page: number,
  scaleTo: number,
  outPrefix: string,
): Promise<string> {
  await execFileAsync(
    "pdftoppm",
    [
      "-jpeg",
      "-scale-to",
      String(scaleTo),
      "-singlefile",
      "-f",
      String(page),
      "-l",
      String(page),
      pdfPath,
      outPrefix,
    ],
    { timeout: 60_000 },
  );
  const bytes = await readFile(`${outPrefix}.jpg`);
  return bytes.toString("base64");
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async appendFileChunk(args) {
    await mkdir(CACHE_DIR, { recursive: true });
    const partPath = partPathFor(args.file_key, args.upload_id);
    const bytes = Buffer.from(args.data_base64, "base64");
    if (args.chunk_index === 0) {
      await writeFile(partPath, bytes);
    } else {
      await appendFile(partPath, bytes);
    }
    const complete = args.chunk_index + 1 >= args.total_chunks;
    if (complete) {
      // Promote the assembled file onto the cache path in one rename:
      // a concurrent reader sees either the old cache file or the new
      // complete one, never a half-written file.
      await rename(partPath, cachePathFor(args.file_key));
    }
    return { received_chunks: args.chunk_index + 1, complete };
  },

  async convertPdfPages(args) {
    await mkdir(CACHE_DIR, { recursive: true });
    const pdfPath = cachePathFor(args.file_key);
    if (args.pdf_base64) {
      await writeFile(pdfPath, Buffer.from(args.pdf_base64, "base64"));
    }
    if (!existsSync(pdfPath)) {
      throw new Error(
        "PDF temporário não encontrado no servidor de conversão.",
      );
    }
    const out: {
      page: number;
      data_base64: string;
      thumb_base64: string;
    }[] = [];
    for (const page of args.pages) {
      const stamp = `${process.pid}-${Date.now()}-${page}`;
      const fullPrefix = join(CACHE_DIR, `pg-${stamp}`);
      const thumbPrefix = join(CACHE_DIR, `th-${stamp}`);
      try {
        const full = await renderPage(pdfPath, page, MAX_EDGE, fullPrefix);
        const thumb = await renderPage(pdfPath, page, THUMB_EDGE, thumbPrefix);
        out.push({ page, data_base64: full, thumb_base64: thumb });
      } finally {
        await rm(`${fullPrefix}.jpg`, { force: true });
        await rm(`${thumbPrefix}.jpg`, { force: true });
      }
    }
    return { pages: out };
  },

  async convertImageFile(args) {
    const dir = await mkdtemp(join(tmpdir(), "hydrodiag-img-"));
    try {
      let input: string;
      if (args.file_key) {
        input = cachePathFor(args.file_key);
        if (!existsSync(input)) {
          throw new Error(
            "Foto temporária não encontrada no servidor de conversão.",
          );
        }
      } else if (args.data_base64) {
        input = join(dir, "input.bin");
        await writeFile(input, Buffer.from(args.data_base64, "base64"));
      } else {
        throw new Error("Nenhuma foto foi enviada ao servidor de conversão.");
      }
      const full = join(dir, "full.jpg");
      const thumb = join(dir, "thumb.jpg");
      await execFileAsync(
        "gm",
        [
          "convert",
          input,
          "-auto-orient",
          "-resize",
          `${MAX_EDGE}x${MAX_EDGE}>`,
          "-quality",
          "78",
          full,
        ],
        { timeout: 30_000 },
      );
      await execFileAsync(
        "gm",
        [
          "convert",
          input,
          "-auto-orient",
          "-resize",
          `${THUMB_EDGE}x${THUMB_EDGE}>`,
          "-quality",
          "60",
          thumb,
        ],
        { timeout: 30_000 },
      );
      const [fullBytes, thumbBytes] = await Promise.all([
        readFile(full),
        readFile(thumb),
      ]);
      return {
        data_base64: fullBytes.toString("base64"),
        thumb_base64: thumbBytes.toString("base64"),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
});
