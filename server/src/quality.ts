// Pure quality / health logic for HydroDiag AI (rodada 1, 2026-12-21).
//
// Everything here is deterministic and side-effect free so the regression
// suite (tests/regression.test.ts, `bun test`) can cover it without a
// database, inference or a browser:
//   - the diagnosis quality gate that runs BEFORE a diagnosis is saved
//     as complete (coverage declared, five sections, certainty labels,
//     page citations that resolve, no link to an external reference);
//   - the duplicate-diagnosis rule (same fault, newer complete wins);
//   - the operator wording of reading failures (never raw transport
//     text, and never "as páginas já lidas estão salvas" when zero
//     pages were read — the document-18 message defect);
//   - document health + content-duplicate classification (a failed
//     duplicate of an already-complete caderno must never block a new
//     consultation, and is removable only with explicit confirmation);
//   - reading-resume arithmetic and page-image state.
//
// actions.ts imports from here; the client imports the health/label
// helpers through the same module (no server-only dependency lives in
// this file).

// ---------------------------------------------------------------------------
// Duplicate-diagnosis rule (operator decision 2026-12-09).
// Two turns of the SAME session are the same fault when their questions
// carry the same meaningful words (case, diacritics, punctuation and
// Portuguese linking words ignored). An older turn is superseded when a
// NEWER turn of the same fault exists AND that newer diagnosis is
// COMPLETE (all five mandatory sections). Nothing is ever deleted
// automatically: the UI marks, the operator confirms, deleteTurn
// re-checks this same rule on the server.
// ---------------------------------------------------------------------------

const FAULT_LINK_WORDS = new Set([
  "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas",
  "o", "a", "os", "as", "e", "um", "uma", "para", "com", "sem",
  "por", "pelo", "pela", "ao", "aos",
]);

export function faultKey(question: string): string {
  const words = question
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !FAULT_LINK_WORDS.has(w));
  return [...new Set(words)].sort().join(" ");
}

export const SECTION_TITLES_PT = [
  "Diagnóstico e Localização no Desenho",
  "Guia de Teste com Multímetro",
  "Como Resolver e Corrigir a Falha",
  "Localização Física no Painel (/ME) e Dados da Peça (/RM)",
  "Próximo Desenho na Sequência",
] as const;

const SECTION_TITLE_KEYS = [
  "diagnostico e localizacao",
  "guia de teste com multimetro",
  "como resolver e corrigir",
  "localizacao fisica",
  "proximo desenho",
];
const SECTION_EMOJIS = ["🚨", "📟", "🛠️", "🗄️", "🔄"].map((e) =>
  e.replace(/[\uFE0F\u200D]/g, ""),
);

function squashHeadingLine(line: string): string {
  return line
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Which of the five mandatory sections a diagnosis contains. A section
// counts when a heading-like line carries it: a "SEC 0N" marker, one of
// the section emojis, or a short line whose text is the section title.
export function diagnosisSectionsPresent(markdown: string): Set<number> {
  const found = new Set<number>();
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const squashed = squashHeadingLine(line);
    const sec = /^sec 0([1-5])\b/.exec(squashed);
    if (sec) {
      found.add(Number(sec[1]));
      continue;
    }
    if (line.length > 140) continue;
    const bare = line.replace(/[\uFE0F\u200D]/g, "");
    const body = squashed.replace(/^[1-5]\s+/, "");
    for (let n = 1; n <= 5; n++) {
      const title = SECTION_TITLE_KEYS[n - 1] ?? "";
      const emoji = SECTION_EMOJIS[n - 1] ?? "";
      if (
        bare.includes(emoji) ||
        (body.length >= 10 &&
          (title.startsWith(body) || body.startsWith(title)))
      ) {
        found.add(n);
        break;
      }
    }
  }
  return found;
}

export function isCompleteDiagnosis(markdown: string): boolean {
  return diagnosisSectionsPresent(markdown).size === 5;
}

export interface TurnLike {
  id: number;
  question: string;
  markdown: string;
  createdAt: Date;
}

export function supersededByMap(
  turns: TurnLike[],
): Map<number, { turn_id: number; created_at: string }> {
  const out = new Map<number, { turn_id: number; created_at: string }>();
  const keys = new Map(turns.map((t) => [t.id, faultKey(t.question)]));
  for (const t of turns) {
    const key = keys.get(t.id) ?? "";
    if (key === "") continue;
    let keeper: TurnLike | null = null;
    for (const u of turns) {
      if (u.id <= t.id) continue;
      if (keys.get(u.id) !== key) continue;
      if (!isCompleteDiagnosis(u.markdown)) continue;
      if (keeper === null || u.id > keeper.id) keeper = u;
    }
    if (keeper) {
      out.set(t.id, {
        turn_id: keeper.id,
        created_at: keeper.createdAt.toISOString(),
      });
    }
  }
  return out;
}

// Diagnoses saved before the certeza × hipótese rule (2026-12-09) carry
// neither label. They are NOT rewritten; the UI badges them as previous
// to the standard so the operator does not read an unlabelled claim as
// confirmed-in-the-drawing.
export const CONFIRMED_LABEL = "[CONFIRMADO NO DESENHO]";
export const HYPOTHESIS_LABEL = "[HIPÓTESE — VERIFICAR EM CAMPO]";

export function hasCertaintyLabels(markdown: string): {
  confirmed: boolean;
  hypothesis: boolean;
} {
  return {
    confirmed: markdown.includes(CONFIRMED_LABEL),
    // Accept the hyphen variant the model sometimes emits.
    hypothesis:
      markdown.includes(HYPOTHESIS_LABEL) ||
      /\[HIP[ÓO]TESE\s*[-—]\s*VERIFICAR EM CAMPO\]/.test(markdown),
  };
}

export function isPreLabelStandard(markdown: string): boolean {
  const labels = hasCertaintyLabels(markdown);
  return !labels.confirmed && !labels.hypothesis;
}

// ---------------------------------------------------------------------------
// Diagnosis quality gate (rodada 1, item 1). Runs on the server before a
// diagnosis is saved as complete. On failure the caller attempts ONE
// automatic repair (regenerate with the problems named) and, if it still
// fails, refuses to save it as complete and tells the operator in clear
// Portuguese what was missing — never raw transport text.
// ---------------------------------------------------------------------------

export interface DiagnosisValidation {
  ok: boolean;
  /** Operator-readable problems, in Portuguese. Empty when ok. */
  issues: string[];
}

const EXTERNAL_CONTEXT_RE =
  /desenho\s+externo|documento\s+externo|folha\s+externa|outro\s+(?:caderno|desenho|documento)|QBDE|\b\d{6,}\s?-\s?PRJ\b/i;

export function validateDiagnosis(
  markdown: string,
  opts: {
    /** Pages actually read for this consultation; null = no drawing. */
    expectedPages: number | null;
    /** Largest page number that exists in the consulted drawings. */
    maxPage: number | null;
  },
): DiagnosisValidation {
  const issues: string[] = [];
  const text = markdown.trim();
  if (text.length < 200) {
    issues.push("o texto do diagnóstico veio curto demais para ser completo");
  }

  // Five mandatory sections.
  const present = diagnosisSectionsPresent(text);
  for (let n = 1; n <= 5; n++) {
    if (!present.has(n)) {
      issues.push(
        `falta a seção ${n} (${SECTION_TITLES_PT[n - 1] ?? ""}) do formato obrigatório`,
      );
    }
  }

  // Declared reading coverage: the diagnosis must state how many pages
  // were read, and that number must be the real total — a diagnosis
  // that claims a different coverage was not produced from this reading.
  if (opts.expectedPages != null && opts.expectedPages > 0) {
    const declared = new Set<number>();
    for (const m of text.matchAll(
      /(\d{1,3})\s*p[áa]ginas?\s+(?:analisadas|lidas)/gi,
    )) {
      declared.add(Number(m[1]));
    }
    for (const m of text.matchAll(
      /(?:lido integralmente|leitura integral)[^.\n]{0,60}?(\d{1,3})\s*p[áa]ginas?/gi,
    )) {
      declared.add(Number(m[1]));
    }
    if (declared.size === 0) {
      issues.push(
        `não declara a cobertura da leitura (o caderno foi lido integralmente — ${opts.expectedPages} páginas analisadas)`,
      );
    } else if (!declared.has(opts.expectedPages)) {
      issues.push(
        `declara cobertura de ${[...declared].join("/")} páginas, mas a leitura desta consulta cobriu ${opts.expectedPages} páginas`,
      );
    }
  }

  // Certainty labels: both markers must be present. When nothing was
  // inferred, the hypothesis marker states exactly that — the label is
  // never a licence to invent an inference.
  const labels = hasCertaintyLabels(text);
  if (!labels.confirmed) {
    issues.push(`não traz o rótulo ${CONFIRMED_LABEL} nas afirmações lidas no desenho`);
  }
  if (!labels.hypothesis) {
    issues.push(
      `não traz o rótulo ${HYPOTHESIS_LABEL} (se nada foi inferido, declarar isso com esse rótulo)`,
    );
  }

  // Page citations must resolve to a folha that exists in the consulted
  // drawings. Ranges ("p. 41–60") are not single-page citations and are
  // skipped, exactly as the linkifier skips them.
  if (opts.maxPage != null && opts.maxPage > 0) {
    const bad = new Set<number>();
    for (const m of text.matchAll(/\b(?:p\.|p[áa]gina)\s?(\d{1,3})\b(?![-–—]\s?\d)/gi)) {
      const page = Number(m[1]);
      if (page < 1 || page > (opts.maxPage ?? 0)) bad.add(page);
    }
    for (const page of bad) {
      issues.push(
        `cita a página ${page}, que não existe nos desenhos consultados (1 a ${opts.maxPage})`,
      );
    }
  }

  // No link to an external reference: a folha-route markdown link whose
  // text is an external ref (FL-16) or a range, and an external-drawing
  // passage that pairs its FL with a page of THIS caderno (the combined
  // citation the linkifier would turn into a misleading link).
  for (const m of text.matchAll(/\[([^\]]+)\]\(#\/folha\?[^)]*\)/g)) {
    const label = m[1] ?? "";
    if (/FL\s?-\s?\d/i.test(label) || /\d\s?[-–—]\s?\d/.test(label)) {
      issues.push(
        `traz link indevido para a referência externa ou intervalo "${label}"`,
      );
    }
  }
  for (const paragraph of text.split(/\n\s*\n/)) {
    if (!EXTERNAL_CONTEXT_RE.test(paragraph)) continue;
    if (
      /\bFL\.?\s?\d{1,3}\b[^\n]{0,40}?\b(?:p\.|p[áa]gina)\s?\d{1,3}\b/i.test(
        paragraph,
      )
    ) {
      issues.push(
        "associa uma folha de desenho externo a uma página deste caderno, o que geraria um link para a folha errada",
      );
      break;
    }
  }

  return { ok: issues.length === 0, issues };
}

export function qualityGateFailureMessage(issues: string[]): string {
  return (
    "O diagnóstico gerado não passou na trava de qualidade e NÃO foi salvo como completo: " +
    issues.join("; ") +
    ". Toque em “Diagnosticar falha” para gerar de novo — a leitura do caderno continua salva e não será repetida."
  );
}

// ---------------------------------------------------------------------------
// Reading-failure wording. Transient infrastructure failures (connection
// resets, timeouts) are not stage failures: they get a large retry
// budget server-side, and the operator only ever reads clear Portuguese
// — never "read ECONNRESET", and never a claim that pages are saved
// when zero pages were read (document 18, 0/100, said exactly that).
// ---------------------------------------------------------------------------

const TRANSIENT_ERROR_PATTERN =
  /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket|fetch failed|network|connection|timed out|timeout|temporary|falhas? tempor[aá]r\w*|overloaded|rate limit|too many requests|\b429\b|\b502\b|\b503\b|InferenceSchemaError|conexão com o serviço de leitura caiu|leitura parou depois de muitas tentativas/i;

const AUTHORED_ERROR_MARKERS = [
  "não existe mais",
  "não está salvo no servidor",
  "não foram encontrados no servidor",
  "não encontrado no servidor de conversão",
];

export function isTransientError(message: string): boolean {
  return TRANSIENT_ERROR_PATTERN.test(message);
}

function savedPagesClause(pagesRead: number | null | undefined): string {
  if (pagesRead == null) {
    return "As páginas já lidas, se houver, estão salvas no servidor";
  }
  if (pagesRead <= 0) {
    return "Nenhuma página foi lida ainda, então não há leitura parcial salva";
  }
  return pagesRead === 1
    ? "A página já lida está salva no servidor"
    : `As ${pagesRead} páginas já lidas estão salvas no servidor`;
}

export function operatorErrorMessage(
  raw: string,
  exhausted: boolean,
  pagesRead?: number | null,
): string {
  if (AUTHORED_ERROR_MARKERS.some((m) => raw.includes(m))) return raw;
  const clause = savedPagesClause(pagesRead);
  const retry =
    pagesRead != null && pagesRead > 0
      ? "toque em «Tentar a leitura de novo» para continuar de onde parou"
      : "toque em «Tentar a leitura de novo» para começar a leitura";
  if (isTransientError(raw)) {
    return exhausted
      ? `A leitura parou depois de muitas tentativas: a conexão com o serviço de leitura caiu repetidas vezes (falhas temporárias de rede). ${clause} — ${retry}.`
      : `A conexão com o serviço de leitura caiu numa etapa (falha temporária de rede). ${clause} e a leitura retoma sozinha em instantes — se ela parar de vez, ${retry}.`;
  }
  return `A leitura parou por um problema inesperado numa etapa do processamento. ${clause} — ${retry}.`;
}

// ---------------------------------------------------------------------------
// Reading resume arithmetic: stages are groups of PAGES_PER_STAGE pages;
// completed chunk indices cover a known number of pages and the next
// stage is the first unfinished chunk (an interrupted reading resumes
// there, never from zero).
// ---------------------------------------------------------------------------

export const PAGES_PER_STAGE = 2;

export function pagesCoveredByChunks(
  chunkIndices: Iterable<number>,
  totalPages: number,
): number {
  let pages = 0;
  for (const idx of chunkIndices) {
    pages += Math.max(
      0,
      Math.min(PAGES_PER_STAGE, totalPages - idx * PAGES_PER_STAGE),
    );
  }
  return pages;
}

export function nextReadingChunk(
  completedChunks: Iterable<number>,
  totalPages: number,
): number | null {
  const done = new Set(completedChunks);
  const chunkCount = Math.ceil(totalPages / PAGES_PER_STAGE);
  for (let c = 0; c < chunkCount; c++) {
    if (!done.has(c)) return c;
  }
  return null;
}

// Page-image state of a document, for the folha viewer and the health
// badges: complete, preparing (backfill running), missing (needs the
// backfill), or unavailable (no file/reading to render from).
export type PageImageState =
  | "complete"
  | "preparing"
  | "missing"
  | "unavailable";

export function pageImageState(input: {
  imagesSaved: number;
  totalPages: number;
  imagesJobStatus: string | null;
  hasFile: boolean;
  hasReading: boolean;
}): PageImageState {
  if (input.imagesSaved >= input.totalPages && input.totalPages > 0) {
    return "complete";
  }
  if (
    input.imagesJobStatus === "queued" ||
    input.imagesJobStatus === "running"
  ) {
    return "preparing";
  }
  if (input.hasFile && input.hasReading) return "missing";
  return "unavailable";
}

// ---------------------------------------------------------------------------
// Document health + content duplicates (rodada 1, item 3).
//
// A document is identified by the SHA-256 of its file bytes
// (contentHash, computed server-side from the stored chunks; null when
// the bytes are not on the server). Two documents of a session with the
// same hash are the same caderno attached twice:
//   - if one is complete (reading + images) and the other is not, the
//     incomplete one is a DUPLICATE: it must not enter the background-
//     reading wait path nor block/delay a new consultation, its health
//     badge says so, and it can be removed ONLY by explicit operator
//     confirmation in the UI (deleteDuplicateDocument re-checks this
//     classification server-side before deleting anything);
//   - a NEW upload whose hash matches a complete document reuses that
//     reading/images instead of re-reading (reuseFromDocumentId).
// Same name + page count WITHOUT a matching hash is only a suspicion:
// it never authorises reuse or removal (a revised caderno can share a
// name), so classification requires the content hash.
// ---------------------------------------------------------------------------

export interface DocumentHealthInput {
  documentId: number;
  name: string;
  kind: string;
  pageCount: number;
  contentHash: string | null;
  hasFile: boolean;
  hasReading: boolean;
  pagesRead: number;
  imagesSaved: number;
  jobStatus: string | null;
  imagesJobStatus: string | null;
}

export type DocumentHealthKind =
  | "complete"
  | "reading"
  | "failed"
  | "partial"
  | "pending"
  | "duplicate";

export interface DocumentHealth {
  documentId: number;
  kind: DocumentHealthKind;
  /** Short badge text, in Portuguese. */
  badge: string;
  /** Longer explanation for the panel, in Portuguese. */
  detail: string;
  /** For a duplicate: the complete document that supersedes it. */
  duplicateOf: number | null;
  /** True when this document must not block a new consultation. */
  nonBlocking: boolean;
  /** True when guided removal may be offered (confirmation required). */
  removable: boolean;
}

function isFullyComplete(d: DocumentHealthInput): boolean {
  return d.hasReading && d.imagesSaved >= d.pageCount && d.pageCount > 0;
}

export function classifyDocuments(
  docs: DocumentHealthInput[],
): Map<number, DocumentHealth> {
  const out = new Map<number, DocumentHealth>();
  // Complete keeper per content hash (the lowest id wins — the first
  // copy that finished is the one kept).
  const keeperByHash = new Map<string, DocumentHealthInput>();
  for (const d of docs) {
    if (!d.contentHash || !isFullyComplete(d)) continue;
    const current = keeperByHash.get(d.contentHash);
    if (!current || d.documentId < current.documentId) {
      keeperByHash.set(d.contentHash, d);
    }
  }
  for (const d of docs) {
    const keeper = d.contentHash ? keeperByHash.get(d.contentHash) : undefined;
    if (keeper && keeper.documentId !== d.documentId && !isFullyComplete(d)) {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "duplicate",
        badge: "duplicado — não bloqueia a consulta",
        detail:
          `Este arquivo é idêntico, pelo conteúdo, ao desenho já completo desta sessão ` +
          `(leitura completa e ${keeper.imagesSaved}/${keeper.pageCount} imagens). ` +
          `Ele não entra na espera da leitura e não atrasa novas consultas. ` +
          `Se quiser, remova-o com confirmação — o desenho completo continua salvo.`,
        duplicateOf: keeper.documentId,
        nonBlocking: true,
        removable: true,
      });
      continue;
    }
    if (isFullyComplete(d)) {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "complete",
        badge: "leitura completa · imagens completas",
        detail: `Leitura completa (${d.pageCount}/${d.pageCount} páginas) e imagens completas (${d.imagesSaved}/${d.pageCount}).`,
        duplicateOf: null,
        nonBlocking: false,
        removable: false,
      });
      continue;
    }
    if (d.jobStatus === "queued" || d.jobStatus === "running") {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "reading",
        badge: `lendo — ${d.pagesRead}/${d.pageCount} páginas`,
        detail: `Leitura em segundo plano: ${d.pagesRead} de ${d.pageCount} páginas já lidas.`,
        duplicateOf: null,
        nonBlocking: false,
        removable: false,
      });
      continue;
    }
    if (d.jobStatus === "failed") {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "failed",
        badge: "falhou — tentar de novo",
        detail:
          d.pagesRead > 0
            ? `A leitura falhou com ${d.pagesRead} de ${d.pageCount} páginas já lidas e salvas — tentar de novo continua de onde parou.`
            : `A leitura falhou antes de ler qualquer página (0 de ${d.pageCount}) — tentar de novo começa a leitura.`,
        duplicateOf: null,
        nonBlocking: false,
        removable: false,
      });
      continue;
    }
    if (d.hasReading && d.imagesSaved < d.pageCount) {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "partial",
        badge: `leitura completa · imagens ${d.imagesSaved}/${d.pageCount}`,
        detail: `Leitura completa; imagens das folhas em preenchimento (${d.imagesSaved} de ${d.pageCount}).`,
        duplicateOf: null,
        nonBlocking: false,
        removable: false,
      });
      continue;
    }
    if (d.pagesRead > 0) {
      out.set(d.documentId, {
        documentId: d.documentId,
        kind: "partial",
        badge: `leitura parcial — ${d.pagesRead}/${d.pageCount} páginas`,
        detail: `Leitura parcial salva: ${d.pagesRead} de ${d.pageCount} páginas já lidas.`,
        duplicateOf: null,
        nonBlocking: false,
        removable: false,
      });
      continue;
    }
    out.set(d.documentId, {
      documentId: d.documentId,
      kind: "pending",
      badge: "sem leitura salva",
      detail: "Sem leitura salva — será lido uma única vez na próxima consulta.",
      duplicateOf: null,
      nonBlocking: false,
      removable: false,
    });
  }
  return out;
}

// Session-level health badge for the history list, aggregated from the
// session's documents (duplicates do not drag the session down: a
// session with a complete caderno plus a failed duplicate is usable).
export function sessionHealthBadge(
  docs: DocumentHealthInput[],
): { badge: string; kind: DocumentHealthKind | "empty" } {
  if (docs.length === 0) return { badge: "sem desenho", kind: "empty" };
  const health = [...classifyDocuments(docs).values()];
  const relevant = health.filter((h) => h.kind !== "duplicate");
  const hasDuplicate = health.some((h) => h.kind === "duplicate");
  const suffix = hasDuplicate ? " · duplicado sem bloquear" : "";
  if (relevant.length > 0 && relevant.every((h) => h.kind === "complete")) {
    return { badge: `leitura completa · imagens completas${suffix}`, kind: "complete" };
  }
  if (relevant.some((h) => h.kind === "reading")) {
    return { badge: `leitura em andamento${suffix}`, kind: "reading" };
  }
  if (relevant.some((h) => h.kind === "failed")) {
    return { badge: `falhou — tentar de novo${suffix}`, kind: "failed" };
  }
  if (relevant.some((h) => h.kind === "partial")) {
    return { badge: `leitura parcial${suffix}`, kind: "partial" };
  }
  return { badge: `sem leitura salva${suffix}`, kind: "pending" };
}
