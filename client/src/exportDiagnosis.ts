// Diagnosis export — texto e PDF (rodada 3, item 7).
//
// Read-only: exporting never alters the saved diagnosis, session or
// markings. The file states up front when it was exported and which
// session/drawing it came from, lists the page citations exactly as
// the tela resolves them (ambiguous ones with every candidate, never
// a guessed folha) and the marked folhas; the PDF additionally
// embeds the cited/marked folha images, with the operator's markings
// drawn on them when they exist.
//
// The PDF is built by hand (no new dependency): A4 text pages in
// Helvetica (WinAnsi — pt-BR accents included) plus one page per
// folha image (JPEG embedded as DCTDecode, the stored 1350px render
// itself). Pure functions: the regression suite pins the text
// content and the PDF structure.

import type {
  AmbiguousFolhaCitation,
  FolhaCitation,
} from "./folha";

export interface ExportMarkedPage {
  docId: number;
  docName: string;
  page: number;
  shapeCount: number;
}

export interface ExportFolhaImage {
  docId: number;
  docName: string;
  page: number;
  fl: number | null;
  marked: boolean;
  shapeCount: number;
  /** JPEG base64 (with markings already drawn when marked), or null. */
  dataBase64: string | null;
}

export interface DiagnosisExportInput {
  sessionId: number;
  sessionTitle: string;
  /** ISO timestamp of the export itself. */
  exportedAt: string;
  question: string;
  focusLabel: string | null;
  /** ISO timestamp the diagnosis was saved. */
  diagnosisCreatedAt: string;
  markdown: string;
  documents: { id: number; name: string; pageCount: number }[];
  citations: FolhaCitation[];
  ambiguousCitations: AmbiguousFolhaCitation[];
  markedPages: ExportMarkedPage[];
}

function formatPtBrDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export function diagnosisExportFilename(
  input: Pick<DiagnosisExportInput, "sessionId" | "exportedAt">,
  ext: "txt" | "pdf",
): string {
  const d = new Date(input.exportedAt);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = Number.isNaN(d.getTime())
    ? "sem-data"
    : `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return `hydrodiag-sessao-${input.sessionId}-diagnostico-${stamp}.${ext}`;
}

export function buildDiagnosisExportText(
  input: DiagnosisExportInput,
  images?: ExportFolhaImage[],
): string {
  const lines: string[] = [];
  lines.push("HydroDiag AI — Diagnóstico eletromecânico PCH/UHE");
  lines.push("=".repeat(60));
  lines.push(`Sessão: ${input.sessionId} — ${input.sessionTitle}`);
  lines.push(
    `Diagnóstico salvo em: ${formatPtBrDateTime(input.diagnosisCreatedAt)}`,
  );
  lines.push(`Exportado em: ${formatPtBrDateTime(input.exportedAt)}`);
  lines.push(`Pergunta do operador: ${input.question}`);
  if (input.focusLabel) lines.push(input.focusLabel);
  lines.push("");
  lines.push("Desenhos desta sessão:");
  if (input.documents.length === 0) {
    lines.push("- (nenhum desenho registrado nesta sessão)");
  } else {
    for (const doc of input.documents) {
      lines.push(`- ${doc.name} (${doc.pageCount} páginas)`);
    }
  }
  lines.push("");
  lines.push("Citações de página/folha deste diagnóstico:");
  if (input.citations.length === 0 && input.ambiguousCitations.length === 0) {
    lines.push("- (nenhuma citação de página resolvida neste diagnóstico)");
  }
  for (const c of input.citations) {
    lines.push(
      `- “${c.label}” → ${c.docName}, página ${c.page}${c.fl != null ? ` (FL${c.fl})` : ""}`,
    );
  }
  for (const a of input.ambiguousCitations) {
    const options = a.candidates
      .map((c) => `${c.docName}, página ${c.page}`)
      .join(" OU ");
    lines.push(
      `- “${a.label}” → citação ambígua (existe em mais de um caderno): ${options}. Nenhum destino foi chutado.`,
    );
  }
  lines.push("");
  lines.push("Folhas com marcações do operador:");
  if (input.markedPages.length === 0) {
    lines.push("- (nenhuma folha marcada nesta sessão)");
  } else {
    for (const m of input.markedPages) {
      lines.push(
        `- ${m.docName}, página ${m.page} — ${m.shapeCount} ${m.shapeCount === 1 ? "marcação" : "marcações"}`,
      );
    }
  }
  if (images) {
    lines.push("");
    lines.push("Imagens das folhas citadas/marcadas (neste PDF, após o texto):");
    if (images.length === 0) {
      lines.push("- (nenhuma folha citada ou marcada para anexar)");
    }
    for (const img of images) {
      lines.push(
        `- ${img.docName}, página ${img.page}${img.fl != null ? ` (FL${img.fl})` : ""}${img.marked ? ` — com ${img.shapeCount} marcações desenhadas` : ""}${img.dataBase64 ? "" : " — IMAGEM NÃO DISPONÍVEL no servidor no momento da exportação"}`,
      );
    }
  } else {
    lines.push("");
    lines.push(
      "Nota: esta é a exportação em texto. As imagens das folhas citadas/marcadas, com as marcações desenhadas, vão na exportação em PDF.",
    );
  }
  lines.push("");
  lines.push("-".repeat(60));
  lines.push("DIAGNÓSTICO COMPLETO");
  lines.push("-".repeat(60));
  lines.push("");
  lines.push(input.markdown.trim());
  lines.push("");
  return lines.join("\n");
}

// --- minimal PDF writer -----------------------------------------------------

const WIN_ANSI_EXTRA: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85,
  "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a,
  "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91, "’": 0x92,
  "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97,
  "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c,
  "ž": 0x9e, "Ÿ": 0x9f,
};

const TEXT_REPLACEMENTS: [RegExp, string][] = [
  [/→/g, "->"],
  [/←/g, "<-"],
  [/≤/g, "<="],
  [/≥/g, ">="],
  [/✓|✔/g, "OK"],
  [/⚠/g, "!"],
  [/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ""],
];

export function encodeWinAnsi(text: string): Uint8Array {
  let cleaned = text;
  for (const [re, rep] of TEXT_REPLACEMENTS) cleaned = cleaned.replace(re, rep);
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const code = ch.codePointAt(0) ?? 63;
    if (code < 0x80) bytes.push(code);
    else if (WIN_ANSI_EXTRA[ch] != null) bytes.push(WIN_ANSI_EXTRA[ch]);
    else if (code >= 0xa0 && code <= 0xff) bytes.push(code);
    else bytes.push(0x3f); // "?" — never a broken stream
  }
  return new Uint8Array(bytes);
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

export function wrapExportLine(line: string, maxChars = 94): string[] {
  if (line.length <= maxChars) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// JPEG dimensions from the SOF0/SOF2 segment — enough to place the
// image on its PDF page without decoding it.
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      const width = ((bytes[i + 7] ?? 0) << 8) | (bytes[i + 8] ?? 0);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0);
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

interface PdfObject {
  body: Uint8Array;
}

function ascii(text: string): Uint8Array {
  return encodeWinAnsi(text);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function buildDiagnosisPdf(
  input: DiagnosisExportInput,
  images: ExportFolhaImage[],
): Uint8Array {
  const text = buildDiagnosisExportText(input, images);
  const rawLines = text.split("\n").flatMap((l) => wrapExportLine(l));
  const LINES_PER_PAGE = 46;
  const textPages: string[][] = [];
  for (let i = 0; i < rawLines.length; i += LINES_PER_PAGE) {
    textPages.push(rawLines.slice(i, i + LINES_PER_PAGE));
  }
  if (textPages.length === 0) textPages.push([""]);

  const usableImages = images
    .map((img) => {
      if (!img.dataBase64) return null;
      const bytes = base64ToBytes(img.dataBase64);
      const size = jpegSize(bytes);
      if (!size) return null;
      return { img, bytes, size };
    })
    .filter((x): x is NonNullable<typeof x> => x != null);

  // Object layout: 1 catalog, 2 pages, 3 font, 4 bold font, then per
  // page: page object + content (+ image XObject for folha pages).
  const objects: PdfObject[] = [];
  const addObject = (body: Uint8Array): number => {
    objects.push({ body });
    return objects.length; // 1-based object number
  };
  // Placeholders for catalog/pages, filled once page numbers are known.
  addObject(ascii(""));
  addObject(ascii(""));
  const fontId = addObject(
    ascii("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"),
  );
  const boldId = addObject(
    ascii("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"),
  );

  const pageIds: number[] = [];
  const A4_W = 595;
  const A4_H = 842;

  for (const pageLines of textPages) {
    const commands: string[] = ["BT", "48 794 Td", "14 TL"];
    pageLines.forEach((line, idx) => {
      const bold =
        idx === 0 && textPages.indexOf(pageLines) === 0
          ? true
          : /^[A-ZÁÉÍÓÚÂÊÔÃÕÇ0-9][A-ZÁÉÍÓÚÂÊÔÃÕÇ0-9 ,/()×-]{6,}$/.test(line.trim()) ||
            line.startsWith("Desenhos desta") ||
            line.startsWith("Citações de") ||
            line.startsWith("Folhas com") ||
            line.startsWith("Imagens das");
      commands.push(`/F${bold ? 2 : 1} ${bold ? 11 : 10} Tf`);
      commands.push(`(${pdfEscape(line)}) Tj`, "T*");
    });
    commands.push("ET");
    const stream = ascii(commands.join("\n"));
    const contentId = addObject(
      concatBytes([
        ascii(`<< /Length ${stream.length} >>\nstream\n`),
        stream,
        ascii("\nendstream"),
      ]),
    );
    const pageId = addObject(
      ascii(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_W} ${A4_H}] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      ),
    );
    pageIds.push(pageId);
  }

  for (const { img, bytes, size } of usableImages) {
    const landscape = size.width >= size.height;
    const pageW = landscape ? A4_H : A4_W;
    const pageH = landscape ? A4_W : A4_H;
    const margin = 36;
    const captionH = 34;
    const availW = pageW - margin * 2;
    const availH = pageH - margin * 2 - captionH;
    const scale = Math.min(availW / size.width, availH / size.height);
    const drawW = Math.round(size.width * scale);
    const drawH = Math.round(size.height * scale);
    const x = Math.round((pageW - drawW) / 2);
    const y = margin;
    const caption = `${img.docName} — página ${img.page}${img.fl != null ? ` (FL${img.fl})` : ""}${img.marked ? ` — com ${img.shapeCount} marcações do operador` : ""} · Sessão ${input.sessionId} · exportado em ${formatPtBrDateTime(input.exportedAt)}`;
    const captionLines = wrapExportLine(caption, landscape ? 118 : 88).slice(0, 2);
    const commands: string[] = [
      "BT",
      `${margin} ${pageH - margin - 12} Td`,
      "13 TL",
      "/F2 10 Tf",
      ...captionLines.flatMap((l) => [`(${pdfEscape(l)}) Tj`, "T*"]),
      "ET",
      "q",
      `${drawW} 0 0 ${drawH} ${x} ${y} cm`,
      "/Im1 Do",
      "Q",
    ];
    const stream = ascii(commands.join("\n"));
    const imageId = addObject(
      concatBytes([
        ascii(
          `<< /Type /XObject /Subtype /Image /Width ${size.width} /Height ${size.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`,
        ),
        bytes,
        ascii("\nendstream"),
      ]),
    );
    const contentId = addObject(
      concatBytes([
        ascii(`<< /Length ${stream.length} >>\nstream\n`),
        stream,
        ascii("\nendstream"),
      ]),
    );
    const pageId = addObject(
      ascii(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldId} 0 R >> /XObject << /Im1 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
      ),
    );
    pageIds.push(pageId);
  }

  objects[0] = { body: ascii("<< /Type /Catalog /Pages 2 0 R >>") };
  objects[1] = {
    body: ascii(
      `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
    ),
  };

  const parts: Uint8Array[] = [ascii("%PDF-1.4\n")];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  objects.forEach((obj, idx) => {
    offsets.push(length);
    const head = ascii(`${idx + 1} 0 obj\n`);
    const tail = ascii("\nendobj\n");
    parts.push(head, obj.body, tail);
    length += head.length + obj.body.length + tail.length;
  });
  const xrefAt = length;
  const xrefLines = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefAt),
    "%%EOF",
    "",
  ];
  parts.push(ascii(xrefLines.join("\n")));
  return concatBytes(parts);
}
