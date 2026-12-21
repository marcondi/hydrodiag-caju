// Render-time normalization of the saved diagnosis Markdown.
//
// Why this exists (2026-12-08 fix): the specialist system prompt lists the
// five mandatory sections as PLAIN lines ("🚨 1. Diagnóstico e Localização
// no Desenho" …), not as Markdown headings, so the model usually emits
// them as plain/bold lines. The report CSS styled `h2` bands and a
// verdict plate via fragile sibling selectors (`.diag-report >
// h2:first-of-type + p + p`), which never matched that output — the
// verdict ("Alarme localizado: FL47/EL — p.49…") rendered as running
// text, the section titles never got their mono bands, and section 5
// ("Próximo Desenho") looked like body text.
//
// This module fixes that at DISPLAY time only: the saved Markdown in
// app.db is never rewritten, and no model prompt or behavior changes.
// Two pure functions:
//
//   normalizeDiagnosisMarkdown — rewrites each section-title line, in
//     place (line count preserved), to `## SEC 0N — <title>`: the emoji
//     is dropped, the number becomes the mono "SEC 0N" marker, and the
//     title becomes a real `h2`, so the `.md-report h2` band applies.
//     Any other ATX heading keeps its text with a leading emoji stripped.
//     Lines inside fenced code blocks are left untouched.
//
//   findReportMarks — on the FINAL Markdown string handed to
//     ReactMarkdown, locates (by 1-based start line) the coverage line
//     ("Caderno lido integralmente — N páginas analisadas") and the
//     verdict paragraph ("Alarme localizado: FL…") inside section 1, so
//     the `p` renderer can give them the `.diag-coverage` /
//     `.diag-verdict` classes directly instead of relying on sibling
//     position. When a diagnosis phrases its opening differently, no
//     line matches and the report simply renders in the base style.

const SECTION_EMOJI: Record<string, number> = {
  "🚨": 1,
  "📟": 2,
  "🛠️": 3,
  "🗄️": 4,
  "🔄": 5,
};

// Canonical titles, in the prompt's own wording. Used only to recognize
// a section-title line (and to supply its number when the line carries
// no digit); the rendered title keeps the model's own words.
const SECTION_TITLES: Record<number, string> = {
  1: "Diagnóstico e Localização no Desenho",
  2: "Guia de Teste com Multímetro (Passo a Passo)",
  3: "Como Resolver e Corrigir a Falha (Procedimento de Campo)",
  4: "Localização Física no Painel (/ME) e Dados da Peça (/RM)",
  5: "Próximo Desenho na Sequência (Se aplicável)",
};

// Leading emoji run: pictographs plus the variation selector (FE0F) and
// zero-width joiner that combine them (e.g. "🛠️" = U+1F6E0 U+FE0F).
const EMOJI_RUN = /^(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+/u;

function stripDiacritics(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function squash(s: string): string {
  return stripDiacritics(s)
    .replace(/[^a-z0-9 /]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function titleMatches(lineTitle: string, section: number): boolean {
  const a = squash(lineTitle);
  const b = squash(SECTION_TITLES[section] ?? "");
  if (a.length < 10 || b.length === 0) return false;
  return b.startsWith(a) || a.startsWith(b);
}

// Section number for a title line, from its emoji, its leading digit, or
// — when it carries neither — from the title text itself. Undefined when
// the line is not one of the five sections.
function sectionOf(
  emoji: string | undefined,
  digit: string | undefined,
  title: string,
): number | undefined {
  if (emoji !== undefined && SECTION_EMOJI[emoji] !== undefined) {
    return SECTION_EMOJI[emoji];
  }
  if (digit !== undefined) {
    const n = Number(digit);
    if (n >= 1 && n <= 5 && titleMatches(title, n)) return n;
    return undefined;
  }
  for (let n = 1; n <= 5; n++) {
    if (titleMatches(title, n)) return n;
  }
  return undefined;
}

export function normalizeDiagnosisMarkdown(markdown: string): string {
  const lines = markdown.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s{0,3}```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading =
      /^(\s{0,3})(#{1,3}\s+)?(\*\*)?\s*(.*?)\s*(\*\*)?\s*$/.exec(line);
    if (!heading) continue;
    const [, indent, hashes, , restRaw] = heading;
    const rest = (restRaw ?? "").trim();
    if (rest === "") continue;

    let body = rest;
    let emoji: string | undefined;
    const emojiMatch = EMOJI_RUN.exec(body);
    if (emojiMatch) {
      // Compare without FE0F/ZWJ so "🛠️" matches the "🛠️" key either way.
      const run = emojiMatch[0].replace(/[\uFE0F\u200D]/g, "");
      for (const key of Object.keys(SECTION_EMOJI)) {
        if (run.includes(key.replace(/[\uFE0F\u200D]/g, ""))) {
          emoji = key;
          break;
        }
      }
      body = body.slice(emojiMatch[0].length).trim();
    }
    let digit: string | undefined;
    const numMatch = /^(\d)\s*[.)]\s+/.exec(body);
    if (numMatch) {
      digit = numMatch[1];
      body = body.slice(numMatch[0].length).trim();
    }
    if (body === "") continue;

    const section = sectionOf(emoji, digit, body);
    if (section !== undefined) {
      lines[i] = `${indent}## SEC 0${section} — ${body}`;
    } else if (emoji !== undefined || emojiMatch) {
      // Any other emoji-led heading: keep the heading, drop the emoji.
      lines[i] = `${indent}${hashes ?? "## "}${body}`;
    }
  }
  return lines.join("\n");
}

export interface ReportMarks {
  /** 1-based start lines of the coverage paragraph(s) in section 1. */
  coverage: Set<number>;
  /** 1-based start lines of the verdict paragraph(s) in section 1. */
  verdict: Set<number>;
}

// A paragraph is a run of non-blank, non-heading, non-fence lines. Its
// start line is the line ReactMarkdown reports as the <p> node's
// position.start.line.
export function findReportMarks(markdown: string): ReportMarks {
  const coverage = new Set<number>();
  const verdict = new Set<number>();
  const lines = markdown.split("\n");
  let inFence = false;
  let inSection1 = false;
  let paraStart = -1;
  let paraText = "";

  const flush = () => {
    if (paraStart < 0 || !inSection1) {
      paraStart = -1;
      paraText = "";
      return;
    }
    const text = paraText;
    // Verdict first: when the coverage line and the verdict run as
    // consecutive lines with no blank line between them they form ONE
    // <p>, and the plate (the element the operator must see) wins over
    // the dial styling for that paragraph.
    if (
      verdict.size === 0 &&
      (/alarme localizado/i.test(text) || /FL\s*\d+\s*\//i.test(text))
    ) {
      verdict.add(paraStart);
    } else if (
      coverage.size === 0 &&
      /caderno lido integralmente|p[áa]ginas analisadas/i.test(text)
    ) {
      coverage.add(paraStart);
    }
    paraStart = -1;
    paraText = "";
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s{0,3}```/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) {
      flush();
      inSection1 = /^## SEC 01\b/.test(line.trim());
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (paraStart < 0) paraStart = i + 1;
    paraText += (paraText ? " " : "") + line.trim();
  }
  flush();
  return { coverage, verdict };
}

// Start line (1-based) of a hast element node, when ReactMarkdown
// provides a position — the key that ties a rendered <p> back to the
// line findReportMarks marked. Returns undefined when absent.
export function hastStartLine(node: unknown): number | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const position = (node as { position?: unknown }).position;
  if (typeof position !== "object" || position === null) return undefined;
  const start = (position as { start?: unknown }).start;
  if (typeof start !== "object" || start === null) return undefined;
  const line = (start as { line?: unknown }).line;
  return typeof line === "number" ? line : undefined;
}
