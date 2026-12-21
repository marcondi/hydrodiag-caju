import {
  ANNOT_COLORS,
  ANNOT_TEXT_MAX,
  DEFAULT_ANNOT_COLOR,
} from "./annotations";
import {
  loadViewerTuning,
  VIEWER_TUNING_DEFAULTS,
  VIEWER_TUNING_RANGES,
  type ViewerTuning,
} from "./viewerTuning";

// Folha (drawing sheet) links inside diagnosis text.
//
// The diagnosis cites pages and folhas of the caderno ("FL47/EL, p.49",
// "página 49", "folha 47", "FL62"). This module turns those citations
// into links to a viewer route (#/folha?s=<sessão>&d=<documento>&p=
// <página>) that shows the corresponding caderno page image in a new
// tab. The parse runs at DISPLAY time over the saved Markdown, so
// diagnoses saved before this feature get links too — nothing is
// regenerated and the caderno is never re-read for this.
//
// Resolution rules (operator spec):
// - "p. N" / "página N" point straight at PDF page N.
// - A combined "FLn/…, p. N" citation points at the cited page N.
// - An FL-only citation ("FL47", "folha 47") resolves through the FL →
//   page map built from the session's SAVED reading (its findings
//   record on which PDF page each folha sits); without a mapping, the
//   nearest page number cited in the surrounding text is used; with
//   neither, NO link is created (never a fake link).
// - AMBIGUIDADE (rodada 2, item 6): numa sessão com vários cadernos, a
//   citação só vira link direto quando documento+página (+FL) são
//   inequívocos. O mapa de FL é montado POR documento (buildFlCandidates):
//   se a mesma FL existe em dois cadernos, se "p. N" existe em mais de
//   um, ou se a página citada não casa com o mapeamento da FL, a
//   citação NÃO aponta para um destino chutado — vira um marcador de
//   ambiguidade (#/folha-ambigua?…) que a tela mostra sublinhado em
//   âmbar e, ao toque, pede a escolha visual do caderno/página antes
//   de abrir. A menção ao nome do desenho no mesmo parágrafo
//   desambigua. Citação inequívoca continua abrindo direto, na mesma
//   aba, como sempre.
// - References to drawings OUTSIDE this caderno (ex.: "FL-16",
//   "FL-13/D9", "EL 13/D9" of the QBDE-CF) and folha RANGES
//   (ex.: "FL1–6") are never linked: the hyphenated forms simply do not
//   match, and a range dash right after the number blocks the match.
// - Melhoria 11 da auditoria: the DOT forms in an external passage
//   ("FL.16", "FL.12" of the QBDE-CF, cited in section 5 next to the
//   external document's number/panel) DO match the FL pattern and
//   used to resolve — through the FL map or the nearest-page
//   fallback — to a sheet of THIS caderno: a misleading link. An
//   FL-only or "folha N" citation that sits in a passage speaking of
//   an external drawing (see inExternalContext) now stays plain text.
//   Explicit page citations ("p. N") are unaffected: in the model's
//   convention a page number always names a page of the attached PDF.
//
// How a link opens (the link renderer in App's TurnView): the
// citation is ALWAYS rendered as a BUTTON, not an <a> — no href at
// all — and a plain activation ALWAYS opens the folha INSIDE this
// tab, by React state only (see handleOpenFolhaInTab in App): no
// new tab, no hash assignment, no URL change of any kind, on any
// device. Reason: in the Muse app shell, ANY new-tab navigation is
// delivered as a downloadable file named "blob_<uuid>", which
// Android shows as a black preview screen — "Não é possível
// visualizar este tipo de arquivo" (operator reports 2026-12-08
// 22:36/22:55 and again 2026-12-09 13:57 on v45). Two earlier gates
// failed on the operator's phone: isTouchDevice() (first fix) and
// isBlobDocument() (v34 — the button only replaced the anchor when
// a blob: document was detected, and the detection does not fire in
// his WebView, so the <a target="_blank"> path kept producing the
// blob: download). No detection is consulted anymore. A deliberate
// new-tab gesture (Ctrl/Cmd/Shift+click, middle-click) in a real
// http(s) document still tries the standalone tab written by the
// diagnosis tab (see buildStandaloneFolhaHtml below), with the
// in-tab open as fallback; the viewer's "Voltar ao diagnóstico"
// button is the way back to the diagnosis.
//
// Page images come from two sources (see FolhaViewer): the server
// action getDocumentPageImage — the primary source, the one a fresh
// tab relies on — and, as a last resort, the page images this browser
// already holds for the live session (stashed into localStorage at
// click time, below). The server's PRIMARY source is the durable
// stored page image (document_page_images): every page converted during
// the background reading is stored, and cadernos read before that store
// existed are backfilled in the background (rendering only, never a
// re-reading) — so the viewer normally needs no on-the-fly render at
// all. Only a page with no stored image falls back to rendering from
// the file bytes kept on the server since the 2026-12-08 retention
// policy; for a caderno attached before that policy, whose bytes were
// deleted when its reading finished, neither source may have the
// image — the viewer then says so honestly instead of inventing one.

export type FolhaDoc = { id: number; name: string; pageCount: number };

export type FolhaTarget = { docId: number; page: number };

export type FolhaLinkContext = {
  sessionId: number;
  documents: FolhaDoc[];
  flMap: Map<number, FolhaTarget>;
  // Rodada 2, item 6: every (document, page) an FL maps to, one entry
  // per document whose saved reading pairs that FL with a page. More
  // than one candidate = ambiguous citation, never a guessed link.
  // Optional so older callers keep working (flMap alone = one
  // candidate per FL).
  flCandidates?: Map<number, FolhaTarget[]>;
};

// Token shapes of the saved inventory findings: folhas appear as
// "FL47", "FL.62/EL", "FL39–51" (a range — never a pairing source) and
// pages as "p.49", "página 49" or the bold paragraph heads the
// consolidation produces ("**p.49 FL47 …**", "**P64 — FL.62/EL:**").
const FL_TOKEN_RE = /\bFL\.?\s?(\d{1,3})(?:\s?\/\s?(?:EL|RB|ME|RM))?/g;
const PAGE_TOKEN_RE =
  /\*\*\s?P(\d{1,3})\b|\b(?:p\.|p[áa]gina)\s?(\d{1,3})/gi;
const SIMPLE_PAGE_RE = /\b(?:p\.|p[áa]gina)\s?(\d{1,3})/gi;
const RANGE_AFTER_RE = /^\s?[-–—]\s?\d/;

// External-drawing context (melhoria 11): the signals that the
// passage under the cursor is talking about ANOTHER drawing — the
// words "desenho/documento externo", "outro caderno/desenho/
// documento", the QBDE panel family, or an external document number
// (…-PRJ). An internal anchor ("neste caderno", "caderno anexado"…)
// re-anchors the passage to THIS caderno when it comes after the
// external signal ("…sai para o desenho externo; já neste caderno,
// ver FL47…" — the FL47 there is internal and keeps its link).
const EXTERNAL_CONTEXT_SRC =
  "desenho\\s+externo|documento\\s+externo|folha\\s+externa|outro\\s+(?:caderno|desenho|documento)|QBDE|\\b\\d{6,}\\s?-\\s?PRJ\\b";
const INTERNAL_ANCHOR_SRC =
  "neste\\s+caderno|deste\\s+caderno|caderno\\s+anexado|neste\\s+desenho|neste\\s+documento";

function lastMatchIndex(src: string, s: string): number {
  let last = -1;
  for (const m of s.matchAll(new RegExp(src, "gi"))) last = m.index;
  return last;
}

// True when the paragraph leading up to `index` speaks of an
// external drawing and no internal anchor after that signal
// re-anchors it to this caderno. The scan starts at the last blank
// line, so a marker on a neighbouring list line of the same block
// ("- Desenho externo: …-PRJ (QBDE-CF)" / "- Folhas de destino:
// FL.16 e FL.12") still covers the citations that follow it.
function inExternalContext(text: string, index: number): boolean {
  const breakAt = text.lastIndexOf("\n\n", index);
  const start = breakAt < 0 ? 0 : breakAt + 2;
  const fragment = text.slice(start, index);
  const ext = lastMatchIndex(EXTERNAL_CONTEXT_SRC, fragment);
  if (ext < 0) return false;
  const anchor = lastMatchIndex(INTERNAL_ANCHOR_SRC, fragment);
  return anchor < ext;
}

// Pairs each FL token of a text with the nearest page token within
// `windowChars` — the shape the saved inventory findings use
// ("**p.49 FL47, drenagem:**", "**P64 — FL.62/EL:**"). Tokens that
// start a range ("FL39–51", "p.41–60") are skipped: a range is not a
// location. First pairing found for an FL wins.
function pairFlWithPages(
  text: string,
  docId: number,
  map: Map<number, FolhaTarget>,
  windowChars: number,
): void {
  const fls: { n: number; idx: number }[] = [];
  for (const m of text.matchAll(FL_TOKEN_RE)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    if (RANGE_AFTER_RE.test(text.slice(m.index + m[0].length))) continue;
    // Melhoria 11: an FL named in an external-drawing passage belongs
    // to THAT drawing — never pair it with a page of this caderno.
    if (inExternalContext(text, m.index)) continue;
    fls.push({ n, idx: m.index });
  }
  if (fls.length === 0) return;
  const pages: { n: number; idx: number }[] = [];
  for (const m of text.matchAll(PAGE_TOKEN_RE)) {
    const n = Number(m[1] ?? m[2]);
    if (!Number.isFinite(n)) continue;
    if (RANGE_AFTER_RE.test(text.slice(m.index + m[0].length))) continue;
    pages.push({ n, idx: m.index });
  }
  if (pages.length === 0) return;
  for (const fl of fls) {
    if (map.has(fl.n)) continue;
    let best: { n: number; dist: number } | null = null;
    for (const pg of pages) {
      const dist = Math.abs(pg.idx - fl.idx);
      if (dist <= windowChars && (best == null || dist < best.dist)) {
        best = { n: pg.n, dist };
      }
    }
    if (best) map.set(fl.n, { docId, page: best.n });
  }
}

// Builds the FL candidates of a session (rodada 2, item 6): the
// FL → page pairing is computed PER DOCUMENT from that document's
// saved one-time reading (authoritative — it is the inventory of the
// whole caderno), so the same FL existing in two cadernos yields two
// candidates and the citation is treated as ambiguous instead of
// silently pointing at whichever pairing was found first. The
// diagnosis texts' own combined "FLn, p. N" citations only feed the
// map when the session has ONE document — with several cadernos the
// text does not say which one it belongs to, and attributing it to
// the first document was exactly the misleading-link heuristic this
// replaces.
export function buildFlCandidates(
  documents: FolhaDoc[],
  readings: { document_id: number; blocks: string[] }[],
  extraTexts: string[],
): Map<number, FolhaTarget[]> {
  const perDoc = new Map<number, Map<number, FolhaTarget>>();
  const mapFor = (docId: number): Map<number, FolhaTarget> => {
    let m = perDoc.get(docId);
    if (!m) {
      m = new Map();
      perDoc.set(docId, m);
    }
    return m;
  };
  for (const r of readings) {
    const m = mapFor(r.document_id);
    for (const block of r.blocks) {
      pairFlWithPages(block, r.document_id, m, 160);
    }
  }
  const onlyDoc = documents.length === 1 ? documents[0] : undefined;
  if (onlyDoc) {
    const m = mapFor(onlyDoc.id);
    for (const text of extraTexts) {
      pairFlWithPages(text, onlyDoc.id, m, 60);
    }
  }
  const candidates = new Map<number, FolhaTarget[]>();
  for (const doc of documents) {
    const m = perDoc.get(doc.id);
    if (!m) continue;
    for (const [fl, target] of m) {
      const list = candidates.get(fl) ?? [];
      if (!list.some((t) => t.docId === target.docId && t.page === target.page)) {
        list.push(target);
      }
      candidates.set(fl, list);
    }
  }
  // Readings of a document no longer in the session list still count
  // as candidates only if that document is listed — otherwise the
  // link could point at a drawing the session does not show. (The
  // loop above already restricts to listed documents.)
  return candidates;
}

// The FL → PDF-page map of a session (first candidate per FL). Kept
// for callers that only need the single-target view; link resolution
// itself uses buildFlCandidates so ambiguity is never hidden.
export function buildFlMap(
  documents: FolhaDoc[],
  readings: { document_id: number; blocks: string[] }[],
  extraTexts: string[],
): Map<number, FolhaTarget> {
  const map = new Map<number, FolhaTarget>();
  for (const [fl, list] of buildFlCandidates(documents, readings, extraTexts)) {
    const first = list[0];
    if (first) map.set(fl, first);
  }
  return map;
}

// One pass, alternation order matters: combined FL+page first, then a
// bare page citation, then "folha N", then an FL-only citation. The
// trailing lookaheads reject ranges ("FL1–6", "p. 49-50") and external
// suffixes ("/D9" and friends); hyphenated external refs ("FL-16")
// never match because the number must follow "FL" directly.
function refRegex(): RegExp {
  return /\bFL\.?\s?(\d{1,3})(\s?\/\s?(?:EL|RB|ME|RM))?[\s,;()\-–—:]{0,5}(?:p\.|p[áa]gina)\s?(\d{1,3})\b(?![-–—]\s?\d)|\b(?:p\.|p[áa]gina)\s?(\d{1,3})\b(?![-–—]\s?\d)|\bfolha\s+(\d{1,3})\b(?![-–—]\s?\d)|\bFL\.?\s?(\d{1,3})(\s?\/\s?(?:EL|RB|ME|RM))?\b(?![-–—]\s?\d)(?!\s?\/\s?\d)/gi;
}

function docsContainingPage(ctx: FolhaLinkContext, page: number): FolhaDoc[] {
  return ctx.documents.filter((d) => page >= 1 && page <= d.pageCount);
}

function flCandidatesFor(
  ctx: FolhaLinkContext,
  fl: number,
): FolhaTarget[] {
  const raw =
    ctx.flCandidates?.get(fl) ??
    (ctx.flMap.get(fl) ? [ctx.flMap.get(fl) as FolhaTarget] : []);
  // A candidate only counts when its document is in the session and
  // the mapped page exists in it.
  return raw.filter((t) => {
    const doc = ctx.documents.find((d) => d.id === t.docId);
    return doc != null && t.page >= 1 && t.page <= doc.pageCount;
  });
}

function normalizeForMention(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

// The document NAMED in the same paragraph as the citation (rodada 2,
// item 6): "no caderno UNIFILAR GERADORES, FL47…" identifies the
// drawing even when another caderno also has an FL47. Only a unique
// mention counts; two names in one paragraph disambiguate nothing.
function docMentionedNear(
  ctx: FolhaLinkContext,
  full: string,
  offset: number,
): FolhaDoc | null {
  if (ctx.documents.length < 2) return null;
  const breakAt = full.lastIndexOf("\n\n", offset);
  const start = breakAt < 0 ? 0 : breakAt + 2;
  const endAt = full.indexOf("\n\n", offset);
  const fragment = normalizeForMention(
    full.slice(start, endAt < 0 ? full.length : endAt),
  );
  const mentioned = ctx.documents.filter((d) => {
    const stem = normalizeForMention(d.name.replace(/\.[^.]+$/, "").trim());
    return stem.length >= 4 && fragment.includes(stem);
  });
  return mentioned.length === 1 ? (mentioned[0] ?? null) : null;
}

// Nearest explicit page citation around a position in the source text —
// the fallback for an FL-only citation with no saved-reading mapping
// ("usar o número de página citado mais próximo no mesmo trecho").
function nearestPageNear(
  full: string,
  offset: number,
  length: number,
): number | null {
  const WINDOW = 220;
  const from = Math.max(0, offset - WINDOW);
  const to = Math.min(full.length, offset + length + WINDOW);
  const slice = full.slice(from, to);
  const center = offset - from + length / 2;
  let best: { n: number; dist: number } | null = null;
  for (const m of slice.matchAll(SIMPLE_PAGE_RE)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    if (RANGE_AFTER_RE.test(slice.slice(m.index + m[0].length))) continue;
    const dist = Math.abs(m.index + m[0].length / 2 - center);
    if (best == null || dist < best.dist) best = { n, dist };
  }
  return best?.n ?? null;
}

// A resolved citation is identifiable by document + page (+ FL when
// the citation named one): all three ride in the href, and the tela
// shows the document name in the link's title.
function linkText(
  ctx: FolhaLinkContext,
  text: string,
  doc: FolhaDoc,
  page: number,
  fl?: number | null,
): string {
  const flPart = fl != null ? `&f=${fl}` : "";
  return `[${text}](#/folha?s=${ctx.sessionId}&d=${doc.id}&p=${page}${flPart})`;
}

// An ambiguous citation is NOT a link to a guessed folha: it carries
// every candidate (document:page) so the tela can mark it visually
// and ask the operator to choose the destination before opening.
function ambiguousText(
  ctx: FolhaLinkContext,
  text: string,
  candidates: FolhaTarget[],
  fl?: number | null,
): string {
  const list = candidates.map((t) => `${t.docId}:${t.page}`).join(",");
  const flPart = fl != null ? `&f=${fl}` : "";
  return `[${text}](#/folha-ambigua?s=${ctx.sessionId}&c=${list}${flPart})`;
}

// Resolves "page N, possibly of FL fl" against the session's
// documents. Direct link only when the destination is unequivocal;
// otherwise the ambiguous marker with every real candidate.
function resolvePageCitation(
  ctx: FolhaLinkContext,
  text: string,
  page: number,
  fl: number | null,
  mentioned: FolhaDoc | null,
): string {
  const containing = docsContainingPage(ctx, page);
  if (containing.length === 0) return text;
  if (mentioned && containing.some((d) => d.id === mentioned.id)) {
    return linkText(ctx, text, mentioned, page, fl);
  }
  if (fl != null) {
    const candidates = flCandidatesFor(ctx, fl);
    const exact = candidates.filter((t) => t.page === page);
    if (exact.length === 1 && exact[0]) {
      const doc = ctx.documents.find((d) => d.id === exact[0]?.docId);
      if (doc) return linkText(ctx, text, doc, page, fl);
    }
    if (exact.length > 1) return ambiguousText(ctx, text, exact, fl);
    if (candidates.length === 1 && candidates[0]) {
      const doc = ctx.documents.find((d) => d.id === candidates[0]?.docId);
      if (doc && containing.some((d) => d.id === doc.id)) {
        return linkText(ctx, text, doc, page, fl);
      }
    }
  }
  if (containing.length === 1 && containing[0]) {
    return linkText(ctx, text, containing[0], page, fl);
  }
  return ambiguousText(
    ctx,
    text,
    containing.map((d) => ({ docId: d.id, page })),
    fl,
  );
}

function linkifySegment(segment: string, ctx: FolhaLinkContext): string {
  return segment.replace(
    refRegex(),
    (
      match: string,
      combinedFl: string | undefined,
      _combinedSuffix: string | undefined,
      combinedPage: string | undefined,
      barePage: string | undefined,
      folhaNum: string | undefined,
      aloneFl: string | undefined,
      _aloneSuffix: string | undefined,
      offset: number,
      full: string,
    ): string => {
      const mentioned = docMentionedNear(ctx, full, offset);
      // Combined "FLn/…, p. N": the cited page is the target, the FL
      // (and a named document) identify WHICH caderno it belongs to.
      if (combinedPage != null) {
        const fl = combinedFl != null ? Number(combinedFl) : null;
        return resolvePageCitation(
          ctx,
          match,
          Number(combinedPage),
          fl,
          mentioned,
        );
      }
      // Bare "p. N" / "página N": direct only when a single caderno
      // contains that page (or the paragraph names the caderno).
      if (barePage != null) {
        return resolvePageCitation(
          ctx,
          match,
          Number(barePage),
          null,
          mentioned,
        );
      }
      // "folha N" and FL-only citations resolve through the per-
      // document FL candidates, then through the nearest page cited
      // nearby; ambiguity at any step marks the citation instead of
      // guessing, and no resolution at all stays plain text.
      const flText = folhaNum ?? aloneFl;
      if (flText != null) {
        // Melhoria 11: in an external-drawing passage the folha named
        // belongs to that other drawing — leave the citation as plain
        // text instead of pointing at a sheet of this caderno.
        if (inExternalContext(full, offset)) return match;
        const fl = Number(flText);
        const candidates = flCandidatesFor(ctx, fl);
        if (mentioned) {
          const mine = candidates.find((t) => t.docId === mentioned.id);
          if (mine) return linkText(ctx, match, mentioned, mine.page, fl);
        }
        if (candidates.length === 1 && candidates[0]) {
          const doc = ctx.documents.find((d) => d.id === candidates[0]?.docId);
          if (doc) return linkText(ctx, match, doc, candidates[0].page, fl);
        }
        if (candidates.length > 1) {
          return ambiguousText(ctx, match, candidates, fl);
        }
        const near = nearestPageNear(full, offset, match.length);
        if (near != null) {
          return resolvePageCitation(ctx, match, near, fl, mentioned);
        }
      }
      return match;
    },
  );
}

// Transforms a diagnosis Markdown, linking every resolvable page/folha
// citation. Fenced and inline code are left untouched (bornes and tags
// live there, not citations).
export function linkifyPageRefs(
  markdown: string,
  ctx: FolhaLinkContext,
): string {
  if (ctx.documents.length === 0) return markdown;
  const parts = markdown.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  return parts
    .map((part, i) => (i % 2 === 1 ? part : linkifySegment(part, ctx)))
    .join("");
}

// Parses a "#/folha?…" href produced by linkifyPageRefs (used by the
// rendered link's click handler to stash the live page image first).
// `fl` is the folha the citation named, when it named one — document,
// page and FL together identify the destination.
export function parseFolhaHref(
  href: string,
): { docId: number; page: number; fl: number | null } | null {
  if (!href.startsWith("#/folha?")) return null;
  const params = new URLSearchParams(href.slice("#/folha?".length));
  const docId = Number(params.get("d"));
  const page = Number(params.get("p"));
  if (!Number.isFinite(docId) || !Number.isFinite(page)) return null;
  const flRaw = params.get("f");
  const fl = flRaw != null && Number.isFinite(Number(flRaw)) ? Number(flRaw) : null;
  return { docId, page, fl };
}

// Parses a "#/folha-ambigua?…" href (rodada 2, item 6): the citation
// could point at more than one caderno/folha, so it carries every
// candidate and the tela asks the operator to choose before opening.
export function parseFolhaAmbiguousHref(
  href: string,
): { candidates: FolhaTarget[]; fl: number | null } | null {
  if (!href.startsWith("#/folha-ambigua?")) return null;
  const params = new URLSearchParams(href.slice("#/folha-ambigua?".length));
  const raw = params.get("c") ?? "";
  const candidates: FolhaTarget[] = [];
  for (const part of raw.split(",")) {
    const [d, p] = part.split(":");
    const docId = Number(d);
    const page = Number(p);
    if (Number.isFinite(docId) && Number.isFinite(page) && page >= 1) {
      candidates.push({ docId, page });
    }
  }
  if (candidates.length < 2) return null;
  const flRaw = params.get("f");
  const fl = flRaw != null && Number.isFinite(Number(flRaw)) ? Number(flRaw) : null;
  return { candidates, fl };
}

// Parses the viewer route "#/folha?s=<sessão>&d=<documento>&p=<página>".
export function parseFolhaHash(
  hash: string,
): { sessionId: number; documentId: number; page: number } | null {
  const m = /^#\/folha\?(.+)$/.exec(hash);
  if (!m || m[1] == null) return null;
  const params = new URLSearchParams(m[1]);
  const sessionId = Number(params.get("s"));
  const documentId = Number(params.get("d"));
  const page = Number(params.get("p"));
  if (
    !Number.isFinite(sessionId) ||
    !Number.isFinite(documentId) ||
    !Number.isFinite(page) ||
    page < 1
  ) {
    return null;
  }
  return { sessionId, documentId, page };
}

export function folhaHash(
  sessionId: number,
  documentId: number,
  page: number,
): string {
  return `#/folha?s=${sessionId}&d=${documentId}&p=${page}`;
}

// True when this document itself was loaded from a blob: URL — the
// Muse shell serves the artifact that way in the operator's browser
// (his address bar showed blob:https://muse.ai/<uuid>). In that state
// NO href can open the app in a new tab: every href resolves against
// the blob: document URL, a blob: URL is only a pointer into the tab
// that created it (the shell revokes it after load), and unwrapping it
// yields just the origin — the app has no http(s) address of its own
// inside that tab. Folha links are therefore buttons, not anchors,
// and open in-tab (see the TurnView link renderer in App). Since v34
// (2026-12-09) not even a deliberate new-tab gesture opens a tab in
// blob: mode: handleOpenFolhaStandalone checks isBlobDocument()
// first and falls back to the in-tab viewer, so window.open is
// unreachable in blob: mode. The standalone tab built by
// buildStandaloneFolhaHtml + the opener-side button wiring in App
// remains only for http(s) documents.

// NOTE 2026-12-09: a touch-device check (isTouchDevice) used to gate
// the in-tab open; it was removed — the operator's phone still got
// the blob: download with it in place, so device detection is not
// trusted for this path. In blob: mode every plain activation opens
// in-tab (see the TurnView link renderer in App).

export function isBlobDocument(): boolean {
  try {
    return window.location.protocol === "blob:";
  } catch {
    return false;
  }
}

// URL of the folha viewer route. NOTE (2026-12-09): diagnosis links
// no longer use this as an href — they are buttons that open the
// viewer in-tab by React state (see the header comment above), after
// the href/new-tab path kept producing the shell's blob: download on
// the operator's phone. Kept for callers that need the viewer's
// absolute URL as TEXT (never as a tap target inside the app): with
// a real http(s) app URL it is that ABSOLUTE URL (path kept, query
// and hash stripped) plus the route hash; in a blob: document there
// is no real URL to point at, so it stays the bare route hash.
export function folhaViewerUrl(
  sessionId: number,
  documentId: number,
  page: number,
): string {
  try {
    const base = new URL(window.location.href);
    if (base.protocol === "http:" || base.protocol === "https:") {
      base.search = "";
      base.hash = "";
      return `${base.toString()}${folhaHash(sessionId, documentId, page)}`;
    }
    return folhaHash(sessionId, documentId, page);
  } catch {
    return folhaHash(sessionId, documentId, page);
  }
}

// --- standalone folha tab (http(s) documents only) ----------------------
// In an http(s) document, a diagnosis link's new-tab gesture opens a
// new tab whose HTML is written by the diagnosis tab itself
// (window.open + document.write). The diagnosis tab fetches the page
// image from the server (getDocumentPageImage) BEFORE writing the
// ready page, so the folha the operator sees still comes from the
// durable server store — never from a blob: and never from the
// localStorage stash. In blob: mode this path is never taken (v34):
// handleOpenFolhaStandalone falls back to the in-tab viewer before
// any window.open.
//
// The written page carries NO JavaScript of its own — no <script>, no
// inline onclick. In the operator's browser the inline script of a
// document written this way does not run at all (2026-12-08 report:
// the folha image and labels rendered, but Anterior, Fechar — a plain
// inline onclick="window.close()" — and Próxima were all dead). The
// three buttons therefore work through the DIAGNOSIS tab: the written
// document is same-origin with its opener (window.open + document
// .write keeps the opener's origin), so after writing the ready page
// the diagnosis tab reaches into it (win.document), attaches the
// click handlers itself, and on Anterior/Próxima fetches the
// neighbouring page image from the server and swaps the image, the
// "PÁGINA N DE … DO CADERNO" label and the tab title in place (see
// wireStandaloneFolhaTab in App). The same wiring attaches PAN (drag
// with the mouse, hand cursor) and mouse-wheel zoom to the folha image
// there — same shared math as the in-app viewer (panzoom.ts) — with
// the zoom level shown in #folha-zoom and reset on every page change.
// The annotation toolbar is wired the same way: the shape tools, the
// Texto tool (a click opens the #folha-text-input box on the folha;
// Enter commits the note and disarms Texto back to Mover (blur
// only commits), a double click on a placed note
// reopens it for editing; with the Mover tool — or with Texto
// itself — pressing on a placed note and dragging moves the note
// itself along the folha instead of panning or stacking a new
// editor on top of it), colour swatches, Desfazer/Limpar and
// "Salvar como foto" are plain elements with ids/classes in the
// written page, and the diagnosis tab owns their state — shapes and
// notes in image pixel coordinates, drawn into the #folha-annot SVG
// overlay (viewBox = the image's natural size) so they follow the
// drawing under pan/zoom, persisted per page on the server (rodada 2, item 5), and exported
// by the opener as a full-resolution PNG download (annotations.ts).
// Fechar is the opener calling
// win.close(); if the browser refuses, the opener writes guidance
// into the folha tab itself. If the diagnosis tab is closed, the
// folha tab simply keeps showing the page it already has.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildStandaloneFolhaHtml(opts: {
  status: "loading" | "ready" | "unavailable" | "error";
  sessionId: number;
  documentId: number;
  page: number;
  docName: string | null;
  totalPages: number | null;
  image: string | null;
}): string {
  const title = opts.docName
    ? escapeHtml(opts.docName)
    : "Folha do caderno";
  const head = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Folha · pág. ${opts.page}</title>
<style>
  body { margin:0; display:flex; flex-direction:column; height:100dvh; overflow:hidden; background:#070d12; color:#e6f0f6; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    background-image: linear-gradient(to right, rgba(33,55,74,.16) 1px, transparent 1px), linear-gradient(to bottom, rgba(33,55,74,.16) 1px, transparent 1px), linear-gradient(to right, rgba(33,55,74,.3) 1px, transparent 1px), linear-gradient(to bottom, rgba(33,55,74,.3) 1px, transparent 1px);
    background-size: 28px 28px, 28px 28px, 140px 140px, 140px 140px; }
  header { flex:none; background:#0e1620; border-bottom:2px solid #22d3ee; padding:12px 16px; }
  @keyframes hd-rise { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:translateY(0); } }
  @keyframes hd-fade { from { opacity:.25; } to { opacity:1; } }
  main { animation: hd-rise .35s cubic-bezier(.22,1,.36,1) both; }
  img.folha { animation: hd-fade .22s cubic-bezier(.22,1,.36,1) both; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation:none !important; transition:none !important; } }
  h1 { font-size:14px; margin:0; color:#fff; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .sub { font-family: "JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:#8ca3b5; margin-top:2px; }
  nav { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-top:10px; flex-wrap:wrap; }
  button { min-height:44px; border:1px solid #21374a; border-radius:4px; background:#14202d; color:#e6f0f6; padding:6px 14px; font-size:14px; font-weight:600; cursor:pointer; transition: border-color .18s cubic-bezier(.22,1,.36,1), background-color .18s cubic-bezier(.22,1,.36,1), color .18s cubic-bezier(.22,1,.36,1), transform .15s cubic-bezier(.22,1,.36,1); }
  button:hover:not(:disabled) { border-color:#22d3ee; }
  button:active:not(:disabled) { transform:scale(.985); }
  button:focus-visible { outline:2px solid #22d3ee; outline-offset:2px; }
  /* Disabled look (Design 2): readable "off", never broken-looking —
     full-strength névoa label on the recessed well instead of the old
     40% ghost. aria-disabled buttons stay clickable so the wiring can
     EXPLAIN why they are off (in #folha-status) when tapped. */
  button:disabled, button[aria-disabled="true"], button.next:disabled, button.next[aria-disabled="true"], button.tool:disabled, button.help:disabled { background:#0a1219; border-color:#21374a; color:#8ca3b5; cursor:not-allowed; }
  button:disabled:hover, button[aria-disabled="true"]:hover { border-color:#21374a; }
  button.next { background:#22d3ee; border-color:#22d3ee; color:#062830; }
  .zoomctl { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  #folha-zoom { font-family: "JetBrains Mono", ui-monospace, Menlo, monospace; font-size:12px; font-weight:600; color:#22d3ee; min-width:44px; text-align:center; }
  button.fit { font-size:12px; padding:6px 10px; min-height:44px; }
  button.zoom { font-size:18px; font-weight:700; min-width:44px; padding:6px 0; }
  #folha-view:focus-visible { outline:2px solid #22d3ee; outline-offset:2px; }
  .tools { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:10px; }
  #folha-tools { display:none; }
  #folha-tools.open { display:flex; }
  button.tool.active { background:#22d3ee; border-color:#22d3ee; color:#062830; }
  .swatches { display:inline-flex; gap:6px; align-items:center; margin:0 4px; }
  .swatches-label { font-family: "JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:#8ca3b5; }
  button.swatch { width:44px; height:44px; min-height:44px; min-width:44px; padding:9px; box-sizing:border-box; background-clip:content-box; border-radius:9999px; border:2px solid #21374a; }
  button.swatch.active { border-color:#fff; box-shadow:0 0 0 2px #22d3ee; }
  main { flex:1; min-height:0; width:100%; max-width:1100px; margin:0 auto; padding:16px 12px; box-sizing:border-box; display:flex; flex-direction:column; }
  #folha-view { flex:1; min-height:0; position:relative; overflow:hidden; border:1px solid #21374a; border-radius:4px; background:#fff; }
  img.folha { display:block; max-width:100%; max-height:100%; background:#fff; cursor:grab; transform-origin:0 0; touch-action:none; user-select:none; -webkit-user-select:none; }
  img.folha.grabbing { cursor:grabbing; }
  img.folha.draw { cursor:crosshair; }
  img.folha.textcur { cursor:text; }
  #folha-text-input { position:absolute; min-height:44px; box-sizing:border-box; z-index:5; border:1px solid #e62e2e; background:rgba(10,15,20,.88); color:#fff; font-weight:700; padding:2px 6px; outline:none; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  #folha-annot { position:absolute; left:0; top:0; width:100%; height:100%; pointer-events:none; transform-origin:0 0; }
  button.help { border-color:#22d3ee; color:#22d3ee; font-weight:700; }
  button.help.active { background:#22d3ee; color:#062830; }
  #folha-help { display:none; margin-top:10px; border:1px solid #155e6b; border-radius:8px; background:#0a1219; padding:12px 14px; }
  #folha-help.open { display:block; }
  #folha-help h2 { margin:0 0 8px; font-family:"JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; letter-spacing:.12em; text-transform:uppercase; color:#22d3ee; }
  #folha-help ul { margin:0; padding:0; list-style:none; }
  #folha-help li { display:flex; gap:10px; margin:8px 0; font-size:14px; line-height:1.55; color:#e6f0f6; }
  #folha-help li .ic { flex:0 0 22px; text-align:center; font-size:16px; }
  #folha-help li strong { color:#fff; }
  #folha-help .persist { margin-top:10px; border:1px solid #21374a; border-radius:4px; background:#14202d; padding:8px 10px; font-size:12px; line-height:1.55; color:#8ca3b5; }
  /* Ajustes finos (Design 6): the calibration panel of the written
     page — same six sliders as the in-app viewer, initial values
     baked from the saved tuning; the opener wires the inputs. */
  button.tuning.active { background:#22d3ee; border-color:#22d3ee; color:#062830; }
  #folha-tuning { display:none; margin-top:10px; border:1px solid #155e6b; border-radius:8px; background:#0a1219; padding:12px 14px; }
  #folha-tuning.open { display:block; }
  #folha-tuning h2 { margin:0 0 4px; font-family:"JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; letter-spacing:.12em; text-transform:uppercase; color:#22d3ee; }
  #folha-tuning .note { margin:0 0 10px; font-size:12px; line-height:1.55; color:#8ca3b5; }
  #folha-tuning .grid { display:grid; gap:10px 24px; }
  @media (min-width:640px) { #folha-tuning .grid { grid-template-columns:1fr 1fr; } }
  #folha-tuning label { display:block; font-size:12px; font-weight:600; color:#e6f0f6; }
  #folha-tuning label .row { display:flex; justify-content:space-between; align-items:baseline; gap:8px; }
  #folha-tuning output { font-family:"JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; font-weight:400; color:#22d3ee; }
  #folha-tuning input[type="range"] { width:100%; margin-top:4px; accent-color:#22d3ee; min-height:44px; }
  #folha-tuning .foot { margin-top:12px; display:flex; align-items:center; gap:12px; }
  #folha-tuning .foot .state { font-family:"JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; color:#8ca3b5; }
  #folha-annot-pages { display:none; margin-left:6px; border:1px solid #155e6b; border-radius:4px; background:#0d2b33; color:#22d3ee; padding:2px 8px; font-family:"JetBrains Mono", ui-monospace, Menlo, monospace; font-size:11px; }
  .msg { border:1px solid #21374a; border-radius:8px; background:#0e1620; padding:24px 20px; }
  .msg h2 { margin:0 0 8px; font-size:17px; color:#fff; }
  .msg p { margin:6px 0; font-size:14px; line-height:1.55; color:#8ca3b5; }
  #folha-status { font-family: "JetBrains Mono", ui-monospace, Menlo, monospace; font-size:12px; color:#f5b83d; min-height:16px; margin-top:8px; }
</style>
</head>
<body>
<header>
  <h1>${title}</h1>
  <p class="sub" id="folha-label">Página ${opts.page}${opts.totalPages != null ? ` de ${opts.totalPages}` : ""} do caderno</p>`;
  if (opts.status === "ready") {
    // No script and no inline handlers in this document (see the note
    // above): the buttons carry only ids and their initial off state;
    // the diagnosis tab wires the clicks from outside.
    // Design 2: the off buttons carry aria-disabled (NOT the
    // disabled attribute) so they stay clickable — the wiring answers
    // a tap on an off button with the reason in #folha-status — and
    // their initial title already states that reason.
    const prevOff = opts.page <= 1;
    const nextOff = opts.totalPages != null && opts.page >= opts.totalPages;
    const prevAria = prevOff ? ' aria-disabled="true"' : "";
    const nextAria = nextOff ? ' aria-disabled="true"' : "";
    const prevTitle = prevOff
      ? "Você já está na primeira página do caderno"
      : "Página anterior";
    const nextTitle = nextOff
      ? "Você já está na última página do caderno"
      : "Próxima página";
    const swatches = ANNOT_COLORS.map(
      (c) =>
        `<button type="button" class="swatch${c.value === DEFAULT_ANNOT_COLOR ? " active" : ""}" data-color="${c.value}" style="background:${c.value}" aria-label="Cor ${c.label}" title="Cor da marcação: ${c.label}"></button>`,
    ).join("");
    // Ajustes finos (Design 6): the six calibration sliders, with the
    // values currently saved in this browser baked in — the opener
    // wires the inputs and keeps them in sync (wireStandaloneFolhaTab
    // in App.tsx). Same fields, ranges and readouts as the in-app
    // viewer's panel (FolhaViewer.tsx).
    const tuning = loadViewerTuning();
    const tuneFields: {
      key: keyof ViewerTuning;
      id: string;
      label: string;
      format: (v: number) => string;
    }[] = [
      {
        key: "zoomStep",
        id: "tune-zoom-step",
        label: "Passo do zoom (botões e teclas +/−)",
        format: (v) => `×${v.toFixed(2)} por toque`,
      },
      {
        key: "wheelSensitivity",
        id: "tune-wheel",
        label: "Sensibilidade da roda do mouse",
        format: (v) =>
          `${Math.round((v / VIEWER_TUNING_DEFAULTS.wheelSensitivity) * 100)}% do padrão`,
      },
      {
        key: "fitDurationMs",
        id: "tune-fit",
        label: "Deslize do “Ajustar à tela”",
        format: (v) => (v === 0 ? "desligado (salto direto)" : `${Math.round(v)} ms`),
      },
      {
        key: "panStep",
        id: "tune-pan",
        label: "Passo das setas (folha ampliada)",
        format: (v) => `${Math.round(v)} px por toque`,
      },
      {
        key: "minZoom",
        id: "tune-min",
        label: "Zoom mínimo",
        format: (v) => `${Math.round(v * 100)}%`,
      },
      {
        key: "maxZoom",
        id: "tune-max",
        label: "Zoom máximo",
        format: (v) => `${Math.round(v * 100)}%`,
      },
    ];
    const tuneRows = tuneFields
      .map((f) => {
        const range = VIEWER_TUNING_RANGES[f.key];
        return `<label><span class="row"><span>${f.label}</span><output id="${f.id}-out" for="${f.id}">${f.format(tuning[f.key])}</output></span><input type="range" id="${f.id}" min="${range.min}" max="${range.max}" step="${range.step}" value="${tuning[f.key]}" aria-label="${f.label}"></label>`;
      })
      .join("");
    const tuneIsDefault = (
      Object.keys(VIEWER_TUNING_DEFAULTS) as (keyof ViewerTuning)[]
    ).every((k) => tuning[k] === VIEWER_TUNING_DEFAULTS[k]);
    return `${head}
  <nav>
    <button type="button" id="btn-prev"${prevAria} title="${prevTitle}">&larr; Anterior</button>
    <span class="zoomctl"><button type="button" id="btn-zoom-out" class="zoom" aria-label="Diminuir zoom" title="Diminuir zoom (−)">−</button><span id="folha-zoom">100%</span><button type="button" id="btn-zoom-in" class="zoom" aria-label="Aumentar zoom" title="Aumentar zoom (+)">+</button><button type="button" id="btn-fit" class="fit" aria-disabled="true" title="A folha já está inteira na tela, ajustada">Ajustar à tela</button></span>
    <button type="button" id="btn-tools" aria-expanded="false" aria-controls="folha-tools">Mostrar ferramentas ▾</button>
    <button type="button" id="btn-next" class="next"${nextAria} title="${nextTitle}">Próxima &rarr;</button>
  </nav>
  <div class="tools" id="folha-tools" role="toolbar" aria-label="Ferramentas de anotação da folha">
    <button type="button" id="tool-move" class="tool active" title="Mover: arrastar desloca a folha; sobre uma forma ou um texto, o arraste move a marcação">Mover</button>
    <button type="button" id="tool-ellipse" class="tool" title="Círculo: arraste sobre a folha para desenhar um círculo de marcação">Círculo</button>
    <button type="button" id="tool-rect" class="tool" title="Retângulo: arraste sobre a folha para desenhar um retângulo de marcação">Retângulo</button>
    <button type="button" id="tool-arrow" class="tool" title="Seta: arraste sobre a folha para desenhar uma seta de marcação">Seta</button>
    <button type="button" id="tool-text" class="tool" title="Texto: toque na folha para escrever uma observação">Texto</button>
    <span class="swatches"><span class="swatches-label" aria-hidden="true">Cor:</span>${swatches}</span>
    <button type="button" id="btn-undo" aria-disabled="true" title="Nada para desfazer nesta página: nenhuma marcação foi alterada ainda">Desfazer</button>
    <button type="button" id="btn-clear" aria-disabled="true" title="Nada para limpar: esta página ainda não tem marcações">Limpar página</button>
    <button type="button" id="btn-clear-all" aria-disabled="true" title="Nada para limpar: nenhuma página deste desenho tem marcações guardadas">Limpar tudo</button>
    <button type="button" id="btn-save" class="next" title="Salvar como foto: baixa um PNG desta folha com as marcações">Salvar como foto</button>
    <button type="button" id="btn-help" class="help" aria-expanded="false" aria-controls="folha-help">? Como usar</button>
    <button type="button" id="btn-tuning" class="tuning" aria-expanded="false" aria-controls="folha-tuning" title="Ajustes finos: calibrar o passo do zoom, a roda do mouse, o deslize do ajuste e os limites do zoom">Ajustes</button>
    <span id="folha-annot-pages" role="status"></span>
    <button type="button" id="btn-close">Fechar</button>
  </div>
  <div id="folha-help" role="region" aria-label="Como usar o visualizador de folha">
    <h2>Como usar a folha</h2>
    <ul>
      <li><span class="ic" aria-hidden="true">✋</span><span><strong>O arraste muda com a ferramenta —</strong><br><strong>Mover:</strong> arrastar numa área livre desloca a folha; sobre uma forma ou um texto já colocado, o arraste move a marcação, não a folha.<br><strong>Círculo, Retângulo ou Seta:</strong> arrastar desenha uma forma nova; sobre uma forma já desenhada, o arraste move essa forma. Sobre um texto, NÃO arrasta o texto — começa um desenho novo por cima dele; para mover um texto, use Mover ou Texto.<br><strong>Texto:</strong> tocar num ponto livre abre a caixa para escrever; sobre um texto já colocado, o arraste move o texto.</span></li>
      <li><span class="ic" aria-hidden="true">◯</span><span><strong>Desenhar e redimensionar —</strong> escolha Círculo, Retângulo ou Seta e arraste sobre a folha para marcar uma área. Ao tocar numa forma ela fica selecionada, com quadradinhos nas pontas: arraste um quadradinho para redimensionar — nos cantos do círculo e do retângulo; nas extremidades da seta, para alongar ou mudar a direção dela. As alças respondem com Mover ou com a ferramenta da própria forma ativa.</span></li>
      <li><span class="ic" aria-hidden="true">T</span><span><strong>Texto —</strong> toque ou clique na folha e escreva a observação. Enter confirma, encerra a ferramenta e volta para Mover; ESC faz o mesmo (com qualquer ferramenta, ESC volta para Mover). Duplo clique sobre um texto edita o conteúdo. Dentro da caixa, Ctrl+Z desfaz palavras; fora, desfaz marcações.</span></li>
      <li><span class="ic" aria-hidden="true">↩</span><span><strong>Ctrl+Z —</strong> desfaz a última alteração, até 10 por página (forma, texto, arrasto, redimensionamento ou Limpar). O botão Desfazer faz o mesmo.</span></li>
      <li><span class="ic" aria-hidden="true">🔍</span><span><strong>Zoom —</strong> a folha abre inteira, ajustada à área da tela; botões − e + na barra, teclas + e − (0 volta ao ajuste), roda do mouse sobre a folha ou Ajustar à tela ampliam a partir daí. A folha é alcançável por Tab: com ela em foco, as setas movem a folha ampliada. Duplo clique em Mover volta ao ajuste à tela — e o Ajustar à tela desliza suavemente de volta, sem salto. Um botão apagado nesta barra não está quebrado: toque nele e ele explica o motivo (Anterior na primeira página, Desfazer sem nada para desfazer…). O botão Ajustes, aqui na barra, calibra o passo do zoom, a sensibilidade da roda, o deslize do ajuste e os limites mínimo e máximo.</span></li>
    </ul>
    <p class="persist">As marcações ficam guardadas no servidor, por página deste desenho: feche a folha, volte outro dia — elas continuam aqui, cada página com as suas. Limpar página apaga só a página atual (Ctrl+Z desfaz); Limpar tudo apaga as marcações de todas as páginas, com confirmação. Salvar como foto continua valendo para guardar uma cópia fora do app.</p>
  </div>
  <div id="folha-tuning" role="region" aria-label="Ajustes finos do visualizador de folha">
    <h2>Ajustes finos do zoom e do deslocamento</h2>
    <p class="note">Calibre o comportamento da folha ao seu gosto — cada mudança vale na hora e fica salva neste navegador, nos dois visualizadores. Os padrões são o comportamento de sempre.</p>
    <div class="grid">${tuneRows}</div>
    <div class="foot"><button type="button" id="tune-reset"${tuneIsDefault ? ' disabled title="Os valores já são os padrões"' : ""}>Restaurar padrões</button><span class="state" id="tune-state">${tuneIsDefault ? "Valores padrão ativos." : ""}</span></div>
  </div>
  <div id="folha-status"></div>
</header>
<main>
  <div id="folha-view" tabindex="0" role="region" aria-label="Folha do caderno. Use as teclas mais e menos para o zoom, zero para ajustar à tela e as setas para mover a folha ampliada."><img class="folha" id="folha-img" alt="Página ${opts.page} do caderno" draggable="false" src="data:image/jpeg;base64,${opts.image ?? ""}"><svg id="folha-annot" preserveAspectRatio="none" aria-hidden="true"></svg><input type="text" id="folha-text-input" maxlength="${ANNOT_TEXT_MAX}" autocomplete="off" enterkeyhint="done" aria-label="Texto da anotação" placeholder="Escreva a observação…" style="display:none"></div>
</main>
</body>
</html>`;
  }
  const message =
    opts.status === "loading"
      ? `<div class="msg"><h2>Carregando a folha…</h2><p>Buscando a imagem da página ${opts.page} guardada no servidor.</p></div>`
      : opts.status === "error"
        ? `<div class="msg"><h2>Não foi possível carregar esta folha</h2><p>Houve uma falha de comunicação ao buscar a imagem da página ${opts.page}. Feche esta aba e toque novamente no link da página no diagnóstico.</p></div>`
        : `<div class="msg"><h2>Folha não disponível</h2><p>A imagem da página ${opts.page} não está guardada no servidor. Os cadernos lidos agora têm a imagem de cada página guardada durante a leitura; para ver esta folha, anexe o arquivo do caderno novamente na sessão — as imagens das páginas são geradas em segundo plano, sem reler o caderno.</p></div>`;
  return `${head}
</header>
<main>${message}</main>
</body>
</html>`;
}

// --- localStorage stash -------------------------------------------------
// At click time the page image the browser already holds for the live
// session (plus its neighbours, for Anterior/Próxima) is copied into
// localStorage under the viewer route's key. The viewer asks the
// SERVER first — a fresh tab must work on its own — and reads this
// stash only as a last resort, for a page the server does not hold.
// All writes are best-effort: quota errors degrade to fewer stashed
// pages, never to a broken click.

const STASH_PREFIX = "hydrodiag:folha:v1:";

function pageKey(sessionId: number, documentId: number, page: number): string {
  return `${STASH_PREFIX}${sessionId}:${documentId}:${page}`;
}

function metaKey(sessionId: number, documentId: number): string {
  return `${STASH_PREFIX}${sessionId}:${documentId}:meta`;
}

export function stashFolha(
  sessionId: number,
  documentId: number,
  docName: string,
  totalPages: number,
  page: number,
  imageForPage: (page: number) => string | null,
): void {
  try {
    localStorage.setItem(
      metaKey(sessionId, documentId),
      JSON.stringify({ name: docName, total: totalPages }),
    );
  } catch {
    // Meta is a nicety; the image itself is what matters.
  }
  const wanted = [page, page - 1, page + 1];
  for (const p of wanted) {
    if (p < 1 || p > totalPages) continue;
    const img = imageForPage(p);
    if (!img) continue;
    try {
      localStorage.setItem(pageKey(sessionId, documentId, p), img);
    } catch {
      // Quota: drop the neighbours and keep (or retry) the clicked page.
      try {
        localStorage.removeItem(pageKey(sessionId, documentId, page - 1));
        localStorage.removeItem(pageKey(sessionId, documentId, page + 1));
        if (p === page) {
          localStorage.setItem(pageKey(sessionId, documentId, p), img);
        }
      } catch {
        // Nothing fits — the viewer falls back to the server.
      }
    }
  }
}

export function readStashedFolha(
  sessionId: number,
  documentId: number,
  page: number,
): string | null {
  try {
    return localStorage.getItem(pageKey(sessionId, documentId, page));
  } catch {
    return null;
  }
}

export function readStashedFolhaMeta(
  sessionId: number,
  documentId: number,
): { name: string; total: number } | null {
  try {
    const raw = localStorage.getItem(metaKey(sessionId, documentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { name?: unknown; total?: unknown };
    if (typeof parsed.name === "string" && typeof parsed.total === "number") {
      return { name: parsed.name, total: parsed.total };
    }
    return null;
  } catch {
    return null;
  }
}

// --- Export citations (rodada 3, item 7) -----------------------------------
//
// The export (texto/PDF) lists the diagnosis' page citations exactly
// as the tela resolves them: unequivocal citations with document +
// page (+ FL), and ambiguous ones with EVERY candidate — never a
// guessed destination. Derived from linkifyPageRefs itself, so the
// export can never disagree with the links on screen.
export interface FolhaCitation {
  label: string;
  docId: number;
  docName: string;
  page: number;
  fl: number | null;
}

export interface AmbiguousFolhaCitation {
  label: string;
  candidates: { docId: number; docName: string; page: number }[];
  fl: number | null;
}

export function extractFolhaCitations(
  markdown: string,
  ctx: FolhaLinkContext,
): { resolved: FolhaCitation[]; ambiguous: AmbiguousFolhaCitation[] } {
  const linked = linkifyPageRefs(markdown, ctx);
  const resolved: FolhaCitation[] = [];
  const ambiguous: AmbiguousFolhaCitation[] = [];
  const seenResolved = new Set<string>();
  const seenAmbiguous = new Set<string>();
  const linkRe = /\[([^\]]+)\]\((#\/folha(?:-ambigua)?\?[^)\s]+)\)/g;
  for (const m of linked.matchAll(linkRe)) {
    const label = m[1] ?? "";
    const href = m[2] ?? "";
    const target = parseFolhaHref(href);
    if (target) {
      const key = `${target.docId}:${target.page}:${target.fl ?? ""}`;
      if (seenResolved.has(key)) continue;
      seenResolved.add(key);
      resolved.push({
        label,
        docId: target.docId,
        docName:
          ctx.documents.find((d) => d.id === target.docId)?.name ??
          `desenho ${target.docId}`,
        page: target.page,
        fl: target.fl,
      });
      continue;
    }
    const amb = parseFolhaAmbiguousHref(href);
    if (amb) {
      const key = `${amb.candidates.map((c) => `${c.docId}:${c.page}`).join(",")}:${amb.fl ?? ""}`;
      if (seenAmbiguous.has(key)) continue;
      seenAmbiguous.add(key);
      ambiguous.push({
        label,
        candidates: amb.candidates.map((c) => ({
          docId: c.docId,
          docName:
            ctx.documents.find((d) => d.id === c.docId)?.name ??
            `desenho ${c.docId}`,
          page: c.page,
        })),
        fl: amb.fl,
      });
    }
  }
  return { resolved, ambiguous };
}
