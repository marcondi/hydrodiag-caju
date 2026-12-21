// Chat PDF page selection (rodada 3, item 8; correções pontuais
// pós-rodada 3: PDF acima do teto de renderização).
//
// The follow-up chat reads at most CHAT_ATTACHMENT_PAGE_LIMIT pages
// of an attached PDF — but WHICH pages is now the operator's choice,
// made BEFORE sending (thumbnails or a page field like "32" /
// "30-33"), instead of silently taking the first four. Pure logic
// so the regression suite pins the limit, the parsing and the
// validation messages.
//
// Total real × teto de escolha: the browser renders at most
// MAX_PAGES_PER_PDF pages of an attached PDF (pdf.ts), so a
// 250-page PDF offers pages 1–200 for choice. The screen must
// declare BOTH numbers — the real total and the choice ceiling —
// and choosing page 230 must say the truth (the page exists, it is
// beyond the choice ceiling), never the false "não existe neste
// PDF (200 páginas)" the rodada 3 audit found. Every function here
// therefore takes totalPages (real) and availablePages (rendered /
// choosable, defaults to the total when nothing was truncated).

export const CHAT_ATTACHMENT_PAGE_LIMIT = 4;

export function defaultChatPages(availablePages: number): number[] {
  const total = Math.max(0, Math.floor(availablePages) || 0);
  return Array.from(
    { length: Math.min(CHAT_ATTACHMENT_PAGE_LIMIT, total) },
    (_, i) => i + 1,
  );
}

// The honest one-line declaration of an attached PDF: real total
// always; the choice ceiling only when rendering truncated it.
export function describeChatPdfPages(
  totalPages: number,
  availablePages: number,
): string {
  const total = Math.max(0, Math.floor(totalPages) || 0);
  const available = Math.max(
    0,
    Math.min(total, Math.floor(availablePages) || 0),
  );
  const base = `PDF · ${total} ${total === 1 ? "página" : "páginas"}`;
  if (available >= total) return base;
  return `${base} · escolha disponível nas primeiras ${available} páginas`;
}

function pageOutsideMessage(
  page: number,
  totalPages: number,
  availablePages: number,
): string {
  if (page < 1 || page > totalPages) {
    return `A página ${page} não existe neste PDF (${totalPages} páginas).`;
  }
  // The page EXISTS — it is only beyond what the browser rendered
  // for choice. Say exactly that, with both numbers.
  return `A página ${page} existe (o PDF tem ${totalPages} páginas), mas está além do teto de escolha: neste anexo dá para escolher entre as primeiras ${availablePages} páginas. Para ler a página ${page}, anexe o trecho do caderno que a contém.`;
}

export interface ChatPageToggleResult {
  selected: number[];
  error: string | null;
}

// Tapping a thumbnail toggles the page. Adding beyond the limit is
// refused with a clear message and the selection is left untouched —
// never silently dropping another page the operator chose.
export function toggleChatPage(
  selected: number[],
  page: number,
  totalPages: number,
  availablePages: number = totalPages,
): ChatPageToggleResult {
  if (page < 1 || page > totalPages || page > availablePages) {
    return {
      selected,
      error: pageOutsideMessage(page, totalPages, availablePages),
    };
  }
  if (selected.includes(page)) {
    return {
      selected: selected.filter((p) => p !== page),
      error: null,
    };
  }
  if (selected.length >= CHAT_ATTACHMENT_PAGE_LIMIT) {
    return {
      selected,
      error: `O chat lê no máximo ${CHAT_ATTACHMENT_PAGE_LIMIT} páginas por mensagem. Desmarque uma página para escolher outra.`,
    };
  }
  return {
    selected: [...selected, page].sort((a, b) => a - b),
    error: null,
  };
}

export interface ChatPageParseResult {
  pages: number[];
  error: string | null;
}

// Parses the page field: "32", "30, 32", "30-33", "30 a 33" mixes.
// Every problem is named in Portuguese; nothing is guessed. A page
// beyond the real total "não existe"; a page that exists but is
// beyond the rendered choice ceiling is named as such — the two
// errors are different truths and read differently.
export function parseChatPageSelection(
  input: string,
  totalPages: number,
  availablePages: number = totalPages,
): ChatPageParseResult {
  const raw = input.trim();
  if (!raw) {
    return {
      pages: [],
      error: "Digite as páginas, por exemplo 32 ou 30-33.",
    };
  }
  const pages = new Set<number>();
  const parts = raw.split(/[,;]+/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const range = /^(\d+)\s*(?:[-–—]|a)\s*(\d+)$/i.exec(part);
    const single = /^(\d+)$/.exec(part);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from > to) {
        return {
          pages: [],
          error: `Intervalo invertido: “${part}”. Escreva da menor para a maior página.`,
        };
      }
      for (let p = from; p <= to; p++) pages.add(p);
    } else if (single) {
      pages.add(Number(single[1]));
    } else {
      return {
        pages: [],
        error: `Não entendi “${part}”. Use páginas como 32, 30, 32 ou 30-33.`,
      };
    }
  }
  const sorted = [...pages].sort((a, b) => a - b);
  const outside = sorted.find((p) => p < 1 || p > totalPages);
  if (outside != null) {
    return {
      pages: [],
      error: pageOutsideMessage(outside, totalPages, availablePages),
    };
  }
  const beyondCeiling = sorted.find((p) => p > availablePages);
  if (beyondCeiling != null) {
    return {
      pages: [],
      error: pageOutsideMessage(beyondCeiling, totalPages, availablePages),
    };
  }
  if (sorted.length > CHAT_ATTACHMENT_PAGE_LIMIT) {
    return {
      pages: [],
      error: `Você escolheu ${sorted.length} páginas, mas o chat lê no máximo ${CHAT_ATTACHMENT_PAGE_LIMIT} por mensagem. Reduza a escolha.`,
    };
  }
  if (sorted.length === 0) {
    return { pages: [], error: "Escolha pelo menos uma página." };
  }
  return { pages: sorted, error: null };
}

export function formatChatPages(pages: number[]): string {
  return [...pages].sort((a, b) => a - b).join(", ");
}
