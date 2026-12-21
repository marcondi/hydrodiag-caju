// Regression suite — rodada 1 (2026-12-21), item 2.
//
// Run with:  bun test          (or: bun run test)
//
// Covers the failure modes that already bit the operator, so a fix
// cannot silently regress through another path:
//   - folha links FL/página (FL47→p.49, FL62→p.64, FL9→p.11) and
//     external references / ranges that must NEVER become links;
//   - the diagnosis quality gate (coverage, five sections, certainty
//     labels, resolvable citations, no external link) and the
//     pre-label-standard badge for old diagnoses;
//   - duplicate diagnosis of the same fault (newer complete kept);
//   - reading resume arithmetic (interrupted reading continues at the
//     first unread stage);
//   - page-image state (complete / preparing / missing / unavailable);
//   - transport errors translated to operator Portuguese, including
//     the zero-pages-read failure message (document 18);
//   - duplicate documents by content (non-blocking, removable only as
//     classified; same name alone never duplicates);
//   - the standalone folha tab (scriptless, viewport for 390px, nav
//     bounds) and pan/zoom clamping used by both viewers at phone
//     width.
//
// Pure logic only: no database, no inference, no browser. The 390px
// layout itself is verified by the audit capture; here we pin the
// markup/CSS contracts that layout depends on (viewport meta, wrap,
// 44px targets, no script in the written tab).

import { describe, expect, test } from "bun:test";
import {
  classifyDocuments,
  isCompleteDiagnosis,
  isPreLabelStandard,
  nextReadingChunk,
  operatorErrorMessage,
  pageImageState,
  pagesCoveredByChunks,
  qualityGateFailureMessage,
  sessionHealthBadge,
  supersededByMap,
  validateDiagnosis,
  type DocumentHealthInput,
} from "../server/src/quality";
import {
  buildFlCandidates,
  buildFlMap,
  buildStandaloneFolhaHtml,
  linkifyPageRefs,
  parseFolhaAmbiguousHref,
  parseFolhaHash,
  parseFolhaHref,
  type FolhaLinkContext,
} from "../client/src/folha";
import {
  AnnotationSaveQueue,
  sanitizeAnnotShapes,
  syncAnnotationPageState,
  type AnnotShape,
} from "../client/src/annotations";
import {
  isNonBlockingDuplicate,
  shouldShowReadingBackgroundNote,
} from "../client/src/docHealth";
import {
  friendlyAnalyzeError,
  friendlyChatAttachError,
  friendlyChatError,
} from "../client/src/errors";
import {
  paginateHistory,
  sessionMatchesHistoryHealth,
  sessionMatchesHistorySearch,
} from "../server/src/history";
import { extractFolhaCitations } from "../client/src/folha";
import {
  buildDiagnosisExportText,
  buildDiagnosisPdf,
  diagnosisExportFilename,
  encodeWinAnsi,
  jpegSize,
  wrapExportLine,
  type DiagnosisExportInput,
} from "../client/src/exportDiagnosis";
import {
  CHAT_ATTACHMENT_PAGE_LIMIT,
  defaultChatPages,
  describeChatPdfPages,
  parseChatPageSelection,
  toggleChatPage,
} from "../client/src/chatPages";
import {
  emptyOfflineCopy,
  isValidOfflineDate,
  mergeOfflineDiagnosis,
  mergeOfflineFolha,
  OfflineFolhaSaveQueue,
  validateOfflineCopy,
  type OfflineCopy,
  type OfflineFolhaCopy,
} from "../client/src/offline";
import { clampPanZoom, PAN_ZOOM_FIT } from "../client/src/panzoom";

// --- fixtures ---------------------------------------------------------------

const DOCS = [{ id: 14, name: "caderno.pdf", pageCount: 100 }];
const READINGS = [
  {
    document_id: 14,
    blocks: [
      "**p.49 FL47, drenagem:** pressostato UHLM, borne 1X2:14",
      "**P64 — FL.62/EL:** comando das bombas",
      "**p.11 FL9:** sinalização do supervisório",
    ],
  },
];

function linkCtx(texts: string[] = []): FolhaLinkContext {
  return {
    sessionId: 15,
    documents: DOCS,
    flMap: buildFlMap(DOCS, READINGS, texts),
  };
}

const COMPLETE_DIAGNOSIS = `🚨 1. Diagnóstico e Localização no Desenho
Caderno lido integralmente — 100 páginas analisadas.
[CONFIRMADO NO DESENHO] Alarme localizado: FL47/EL, p.49, borne 1X2:14.
[HIPÓTESE — VERIFICAR EM CAMPO] O contato do pressostato pode estar aberto; verificar continuidade em campo.

📟 2. Guia de Teste com Multímetro (Passo a Passo)
Ponta preta no borne de referência indicado no desenho; ponta vermelha no borne 1X2:14. Medir a tensão do circuito conforme o desenho: esperado o valor nominal em condição normal e zero em falha. Alerta de segurança NR-10.

🛠️ 3. Como Resolver e Corrigir a Falha (Procedimento de Campo)
Substituir o cartucho e rearmar, com a máquina bloqueada.

🗄️ 4. Localização Física no Painel (/ME) e Dados da Peça (/RM)
Coluna do painel indicada na folha mecânica; código na relação de materiais.

🔄 5. Próximo Desenho na Sequência (Se aplicável)
Nenhum desenho externo é necessário para esta falha.`;

function docInput(
  partial: Partial<DocumentHealthInput>,
): DocumentHealthInput {
  return {
    documentId: 1,
    name: "caderno.pdf",
    kind: "pdf",
    pageCount: 100,
    contentHash: null,
    hasFile: true,
    hasReading: false,
    pagesRead: 0,
    imagesSaved: 0,
    jobStatus: null,
    imagesJobStatus: null,
    ...partial,
  };
}

// --- folha links --------------------------------------------------------------

describe("links de folha FL/página", () => {
  test("mapa FL→página da leitura salva: FL47→49, FL62→64, FL9→11", () => {
    const map = buildFlMap(DOCS, READINGS, []);
    expect(map.get(47)).toEqual({ docId: 14, page: 49 });
    expect(map.get(62)).toEqual({ docId: 14, page: 64 });
    expect(map.get(9)).toEqual({ docId: 14, page: 11 });
  });

  test("citação combinada FL47/EL, p.49 vira link para a página 49", () => {
    const out = linkifyPageRefs("Ver FL47/EL, p.49 no caderno.", linkCtx());
    expect(out).toContain("[FL47/EL, p.49](#/folha?s=15&d=14&p=49&f=47)");
  });

  test("FL sozinha resolve pelo mapa da leitura", () => {
    const out = linkifyPageRefs("O contato está na FL62.", linkCtx());
    expect(out).toContain("[FL62](#/folha?s=15&d=14&p=64&f=62)");
  });

  test("página explícita vira link direto", () => {
    const out = linkifyPageRefs("Confira a página 11.", linkCtx());
    expect(out).toContain("[página 11](#/folha?s=15&d=14&p=11)");
  });

  test("referência externa FL-16 / FL-13/D9 nunca vira link", () => {
    const out = linkifyPageRefs(
      "O sinal sai para FL-16 e FL-13/D9 do QBDE-CF.",
      linkCtx(),
    );
    expect(out).not.toContain("#/folha");
  });

  test("FL.16 de desenho externo não vira link para este caderno", () => {
    const out = linkifyPageRefs(
      "Desenho externo: 10001879846-PRJ (QBDE-CF).\n\n- Folhas de destino: FL.16 e FL.12",
      linkCtx(),
    );
    expect(out).not.toContain("#/folha");
  });

  test("intervalos FL1–6 e p. 41–60 nunca viram link", () => {
    const out = linkifyPageRefs(
      "Folhas FL1–6, páginas p. 41–60 do caderno.",
      linkCtx(),
    );
    expect(out).not.toContain("#/folha");
  });

  test("código (fenced/inline) não é linkificado", () => {
    const out = linkifyPageRefs("Use `FL47, p.49` no relatório.", linkCtx());
    expect(out).not.toContain("#/folha");
  });

  test("rota da folha faz parse de sessão/documento/página", () => {
    expect(parseFolhaHash("#/folha?s=19&d=19&p=30")).toEqual({
      sessionId: 19,
      documentId: 19,
      page: 30,
    });
    expect(parseFolhaHash("#/outra")).toBeNull();
  });
});

// --- quality gate ---------------------------------------------------------------

describe("trava de qualidade do diagnóstico", () => {
  const opts = { expectedPages: 100, maxPage: 100 };

  test("diagnóstico completo passa", () => {
    expect(validateDiagnosis(COMPLETE_DIAGNOSIS, opts)).toEqual({
      ok: true,
      issues: [],
    });
    expect(isCompleteDiagnosis(COMPLETE_DIAGNOSIS)).toBe(true);
  });

  test("seção faltando reprova e nomeia a seção", () => {
    const broken = COMPLETE_DIAGNOSIS.replace(
      "🔄 5. Próximo Desenho na Sequência (Se aplicável)",
      "Encerramento",
    );
    const r = validateDiagnosis(broken, opts);
    expect(r.ok).toBe(false);
    expect(r.issues.join(" ")).toContain("seção 5");
  });

  test("cobertura não declarada ou divergente reprova", () => {
    const noCoverage = COMPLETE_DIAGNOSIS.replace(
      "Caderno lido integralmente — 100 páginas analisadas.",
      "Diagnóstico a seguir.",
    );
    expect(validateDiagnosis(noCoverage, opts).ok).toBe(false);
    const wrongCoverage = COMPLETE_DIAGNOSIS.replace(
      "100 páginas analisadas",
      "12 páginas analisadas",
    );
    const r = validateDiagnosis(wrongCoverage, opts);
    expect(r.ok).toBe(false);
    expect(r.issues.join(" ")).toContain("100 páginas");
  });

  test("rótulos de certeza faltando reprovam", () => {
    const noLabels = COMPLETE_DIAGNOSIS.replaceAll(
      "[CONFIRMADO NO DESENHO] ",
      "",
    ).replaceAll("[HIPÓTESE — VERIFICAR EM CAMPO] ", "");
    const r = validateDiagnosis(noLabels, opts);
    expect(r.ok).toBe(false);
    expect(r.issues.join(" ")).toContain("CONFIRMADO NO DESENHO");
    expect(r.issues.join(" ")).toContain("HIPÓTESE");
    expect(isPreLabelStandard(noLabels)).toBe(true);
    expect(isPreLabelStandard(COMPLETE_DIAGNOSIS)).toBe(false);
  });

  test("citação de página inexistente reprova", () => {
    const bad = COMPLETE_DIAGNOSIS.replace("p.49", "p.130");
    const r = validateDiagnosis(bad, opts);
    expect(r.ok).toBe(false);
    expect(r.issues.join(" ")).toContain("página 130");
  });

  test("link indevido para referência externa reprova", () => {
    const bad =
      COMPLETE_DIAGNOSIS + "\n\nVer [FL-16](#/folha?s=15&d=14&p=16).";
    expect(validateDiagnosis(bad, opts).ok).toBe(false);
  });

  test("folha externa associada a página deste caderno reprova", () => {
    const bad =
      COMPLETE_DIAGNOSIS +
      "\n\nDesenho externo 10001879846-PRJ: destino FL.16, p.49.";
    expect(validateDiagnosis(bad, opts).ok).toBe(false);
  });

  test("mensagem de reprovação é português claro, sem texto cru", () => {
    const msg = qualityGateFailureMessage(["falta a seção 5"]);
    expect(msg).toContain("NÃO foi salvo como completo");
    expect(msg).toContain("falta a seção 5");
    expect(msg).not.toMatch(/ECONNRESET|timeout|Error/i);
  });
});

// --- duplicate diagnosis --------------------------------------------------------

describe("diagnóstico duplicado da mesma falha", () => {
  const turn = (
    id: number,
    question: string,
    markdown: string,
  ) => ({ id, question, markdown, createdAt: new Date(2026, 11, id) });

  test("antigo é substituído pelo mais recente completo", () => {
    const turns = [
      turn(1, "Nível baixo poço de drenagem", "diagnóstico antigo"),
      turn(2, "nivel baixo poço drenagem", COMPLETE_DIAGNOSIS),
    ];
    const map = supersededByMap(turns);
    expect(map.get(1)?.turn_id).toBe(2);
    expect(map.has(2)).toBe(false);
  });

  test("mais recente incompleto não substitui ninguém", () => {
    const turns = [
      turn(1, "Nível baixo poço de drenagem", COMPLETE_DIAGNOSIS),
      turn(2, "nivel baixo poço drenagem", "incompleto"),
    ];
    expect(supersededByMap(turns).size).toBe(0);
  });

  test("falhas diferentes não se substituem", () => {
    const turns = [
      turn(1, "Baixa pressão de óleo", "antigo"),
      turn(2, "Falta de tensão no CSG2", COMPLETE_DIAGNOSIS),
    ];
    expect(supersededByMap(turns).size).toBe(0);
  });
});

// --- reading resume + page images ----------------------------------------------

describe("leitura retomada e imagens das folhas", () => {
  test("páginas cobertas pelas etapas salvas", () => {
    expect(pagesCoveredByChunks([0, 1, 2], 100)).toBe(6);
    expect(pagesCoveredByChunks([49], 100)).toBe(2);
    expect(pagesCoveredByChunks([], 100)).toBe(0);
    expect(pagesCoveredByChunks([0], 1)).toBe(1);
  });

  test("retoma na primeira etapa não lida, nunca do zero", () => {
    expect(nextReadingChunk([0, 1, 3], 100)).toBe(2);
    expect(nextReadingChunk([], 100)).toBe(0);
    expect(
      nextReadingChunk(
        Array.from({ length: 50 }, (_, i) => i),
        100,
      ),
    ).toBeNull();
  });

  test("estado das imagens: completa/preparando/faltando/indisponível", () => {
    const base = {
      totalPages: 130,
      imagesJobStatus: null,
      hasFile: true,
      hasReading: true,
    };
    expect(pageImageState({ ...base, imagesSaved: 130 })).toBe("complete");
    expect(
      pageImageState({
        ...base,
        imagesSaved: 40,
        imagesJobStatus: "running",
      }),
    ).toBe("preparing");
  });

  test("imagem ausente com arquivo+leitura pede preenchimento", () => {
    expect(
      pageImageState({
        imagesSaved: 0,
        totalPages: 100,
        imagesJobStatus: null,
        hasFile: true,
        hasReading: true,
      }),
    ).toBe("missing");
    expect(
      pageImageState({
        imagesSaved: 0,
        totalPages: 100,
        imagesJobStatus: "queued",
        hasFile: true,
        hasReading: true,
      }),
    ).toBe("preparing");
    expect(
      pageImageState({
        imagesSaved: 0,
        totalPages: 100,
        imagesJobStatus: null,
        hasFile: false,
        hasReading: false,
      }),
    ).toBe("unavailable");
  });
});

// --- transport / failure wording -------------------------------------------------

describe("erro de transporte traduzido", () => {
  test("ECONNRESET nunca chega cru à tela", () => {
    const msg = friendlyAnalyzeError(new Error("read ECONNRESET"), true);
    expect(msg).not.toContain("ECONNRESET");
    expect(msg).toContain("falha de comunicação");
  });

  test("timeout e resultado não confirmado são traduzidos", () => {
    expect(
      friendlyAnalyzeError(new Error("Web artifact inference timed out"), false),
    ).toContain("demorou além do limite");
    expect(
      friendlyAnalyzeError(
        new Error("The app could not confirm the result. Reload to check."),
        false,
      ),
    ).toContain("pode ter sido salvo mesmo assim");
  });

  test("falha com zero páginas lidas não diz que há páginas salvas", () => {
    const msg = operatorErrorMessage("read ECONNRESET", true, 0);
    expect(msg).toContain("Nenhuma página foi lida ainda");
    expect(msg).not.toContain("já lidas estão salvas");
    // The stored pre-fix wording is re-sanitized to the true state.
    const stored =
      "A leitura parou depois de muitas tentativas: a conexão com o serviço de leitura caiu repetidas vezes (falhas temporárias de rede). As páginas já lidas estão salvas no servidor — toque em «Tentar a leitura de novo» para continuar de onde parou.";
    const fixed = operatorErrorMessage(stored, true, 0);
    expect(fixed).toContain("Nenhuma página foi lida ainda");
    expect(fixed).not.toContain("já lidas estão salvas");
  });

  test("falha com páginas lidas diz quantas estão salvas", () => {
    expect(operatorErrorMessage("read ECONNRESET", true, 54)).toContain(
      "As 54 páginas já lidas estão salvas",
    );
  });
});

// --- duplicate documents + health -------------------------------------------------

describe("documento duplicado e saúde da sessão", () => {
  const keeper = docInput({
    documentId: 17,
    contentHash: "abc",
    hasReading: true,
    pagesRead: 100,
    imagesSaved: 100,
    jobStatus: "done",
  });
  const failedDup = docInput({
    documentId: 18,
    contentHash: "abc",
    jobStatus: "failed",
  });

  test("duplicado falhado não bloqueia e é removível (com confirmação)", () => {
    const health = classifyDocuments([keeper, failedDup]);
    expect(health.get(17)?.kind).toBe("complete");
    expect(health.get(17)?.badge).toContain("leitura completa");
    expect(health.get(17)?.badge).toContain("imagens completas");
    const dup = health.get(18);
    expect(dup?.kind).toBe("duplicate");
    expect(dup?.nonBlocking).toBe(true);
    expect(dup?.removable).toBe(true);
    expect(dup?.duplicateOf).toBe(17);
  });

  test("sessão com duplicado falhado continua saudável no selo", () => {
    const badge = sessionHealthBadge([keeper, failedDup]);
    expect(badge.kind).toBe("complete");
    expect(badge.badge).toContain("duplicado sem bloquear");
  });

  test("mesmo nome sem mesmo conteúdo NÃO é duplicado", () => {
    const revised = docInput({
      documentId: 18,
      contentHash: "outro-conteudo",
      jobStatus: "failed",
    });
    const health = classifyDocuments([keeper, revised]);
    expect(health.get(18)?.kind).toBe("failed");
    expect(health.get(18)?.badge).toContain("falhou — tentar de novo");
    expect(health.get(18)?.removable).toBe(false);
    expect(health.get(18)?.nonBlocking).toBe(false);
  });

  test("sem hash não há duplicado nem remoção", () => {
    const noHash = docInput({ documentId: 18, jobStatus: "failed" });
    const health = classifyDocuments([keeper, noHash]);
    expect(health.get(18)?.kind).toBe("failed");
    expect(health.get(18)?.removable).toBe(false);
  });

  test("dois completos idênticos: nenhum é removível", () => {
    const twin = docInput({
      documentId: 18,
      contentHash: "abc",
      hasReading: true,
      pagesRead: 100,
      imagesSaved: 100,
      jobStatus: "done",
    });
    const health = classifyDocuments([keeper, twin]);
    expect(health.get(18)?.kind).toBe("complete");
    expect(health.get(18)?.removable).toBe(false);
  });

  test("selos de leitura parcial e em andamento", () => {
    const partial = classifyDocuments([
      docInput({ documentId: 15, pagesRead: 54, jobStatus: "failed" }),
    ]);
    expect(partial.get(15)?.badge).toContain("falhou — tentar de novo");
    expect(partial.get(15)?.detail).toContain("54 de 100");
    const reading = classifyDocuments([
      docInput({ documentId: 20, pagesRead: 30, jobStatus: "running" }),
    ]);
    expect(reading.get(20)?.kind).toBe("reading");
    expect(reading.get(20)?.badge).toContain("30/100");
  });
});

// --- rodada 2: citações ambíguas, marcações, botão morto --------------------

describe("citações estruturadas e ambiguidade (rodada 2, item 6)", () => {
  const DOCS2 = [
    { id: 17, name: "UNIFILAR GERADORES.pdf", pageCount: 100 },
    { id: 21, name: "QDCC COMANDO.pdf", pageCount: 60 },
  ];
  const READINGS2 = [
    {
      document_id: 17,
      blocks: ["**p.49 FL47, drenagem:** pressostato", "**p.11 FL9:** sinalização"],
    },
    {
      document_id: 21,
      blocks: ["**p.20 FL47, comando:** contator", "**p.55 FL30:** bornes"],
    },
  ];
  const ctx2 = (): FolhaLinkContext => ({
    sessionId: 18,
    documents: DOCS2,
    flMap: buildFlMap(DOCS2, READINGS2, []),
    flCandidates: buildFlCandidates(DOCS2, READINGS2, []),
  });

  test("FL em dois cadernos: candidatos por documento, sem primeiro-vence", () => {
    const c = buildFlCandidates(DOCS2, READINGS2, []);
    expect(c.get(47)).toEqual([
      { docId: 17, page: 49 },
      { docId: 21, page: 20 },
    ]);
    expect(c.get(30)).toEqual([{ docId: 21, page: 55 }]);
  });

  test("FL47 sozinha em sessão com dois cadernos vira ambiguidade, não link chutado", () => {
    const out = linkifyPageRefs("O contato está na FL47.", ctx2());
    expect(out).not.toContain("#/folha?s=");
    expect(out).toContain("#/folha-ambigua?s=18&c=17:49,21:20&f=47");
    const parsed = parseFolhaAmbiguousHref(
      "#/folha-ambigua?s=18&c=17:49,21:20&f=47",
    );
    expect(parsed?.candidates).toEqual([
      { docId: 17, page: 49 },
      { docId: 21, page: 20 },
    ]);
    expect(parsed?.fl).toBe(47);
  });

  test("FL30 só num caderno continua abrindo direto, com documento+página+FL", () => {
    const out = linkifyPageRefs("Ver FL30 dos bornes.", ctx2());
    expect(out).toContain("[FL30](#/folha?s=18&d=21&p=55&f=30)");
    expect(parseFolhaHref("#/folha?s=18&d=21&p=55&f=30")).toEqual({
      docId: 21,
      page: 55,
      fl: 30,
    });
  });

  test("combinada FL47, p.49 desambigua pela página mapeada", () => {
    const out = linkifyPageRefs("Ver FL47, p.49 no caderno.", ctx2());
    expect(out).toContain("](#/folha?s=18&d=17&p=49&f=47)");
  });

  test("página que existe nos dois cadernos é ambígua; só num, direta", () => {
    const amb = linkifyPageRefs("Confira a página 20.", ctx2());
    expect(amb).toContain("#/folha-ambigua?s=18&c=17:20,21:20");
    const direct = linkifyPageRefs("Confira a página 90.", ctx2());
    expect(direct).toContain("[página 90](#/folha?s=18&d=17&p=90)");
  });

  test("nome do desenho no parágrafo desambigua a FL", () => {
    const out = linkifyPageRefs(
      "No caderno QDCC COMANDO, o contator está na FL47.",
      ctx2(),
    );
    expect(out).toContain("[FL47](#/folha?s=18&d=21&p=20&f=47)");
  });

  test("externa e intervalo continuam sem link mesmo com dois cadernos", () => {
    const out = linkifyPageRefs(
      "Sai para FL-16 do QBDE-CF; folhas FL1–6 e p. 41–60.",
      ctx2(),
    );
    expect(out).not.toContain("#/folha");
  });

  test("diagnóstico antigo de um caderno só mantém os links de sempre", () => {
    const out = linkifyPageRefs(
      "Ver FL47/EL, p.49 e FL62.",
      linkCtx(),
    );
    expect(out).toContain("[FL47/EL, p.49](#/folha?s=15&d=14&p=49&f=47)");
    expect(out).toContain("[FL62](#/folha?s=15&d=14&p=64&f=62)");
  });
});

describe("marcações persistentes — validação (rodada 2, item 5)", () => {
  test("formas válidas passam limpas; texto aparado e limitado", () => {
    const clean = sanitizeAnnotShapes([
      { kind: "ellipse", x1: 10, y1: 20, x2: 300, y2: 200, color: "#e62e2e" },
      {
        kind: "text",
        x1: 5,
        y1: 5,
        x2: 5,
        y2: 5,
        color: "#f5b301",
        text: "  verificar fusível  ",
      },
    ]);
    expect(clean?.length).toBe(2);
    expect(clean?.[1]?.text).toBe("verificar fusível");
  });

  test("linha corrompida degrada para null, nunca quebra a folha", () => {
    expect(sanitizeAnnotShapes("lixo")).toBeNull();
    expect(sanitizeAnnotShapes([{ kind: "spray", x1: 0, y1: 0, x2: 1, y2: 1, color: "#e62e2e" }])).toBeNull();
    expect(
      sanitizeAnnotShapes([
        { kind: "rect", x1: Number.NaN, y1: 0, x2: 1, y2: 1, color: "#e62e2e" },
      ]),
    ).toBeNull();
    expect(
      sanitizeAnnotShapes([
        { kind: "rect", x1: 0, y1: 0, x2: 999999, y2: 1, color: "#e62e2e" },
      ]),
    ).toBeNull();
    expect(
      sanitizeAnnotShapes(
        Array.from({ length: 201 }, () => ({
          kind: "rect",
          x1: 0,
          y1: 0,
          x2: 1,
          y2: 1,
          color: "#e62e2e",
        })),
      ),
    ).toBeNull();
  });

  test("nota vazia não persiste; forma sem texto não ganha texto", () => {
    const clean = sanitizeAnnotShapes([
      { kind: "text", x1: 1, y1: 1, x2: 1, y2: 1, color: "#2f7bff", text: "   " },
      { kind: "arrow", x1: 0, y1: 0, x2: 9, y2: 9, color: "#1fb574", text: "x" },
    ]);
    expect(clean?.length).toBe(1);
    expect(clean?.[0]?.text).toBeUndefined();
  });
});


describe("corrida de salvamento das marcações (conserto da validação da rodada 2)", () => {
  const shape = (x: number): AnnotShape => ({
    kind: "ellipse",
    x1: x,
    y1: 10,
    x2: x + 100,
    y2: 90,
    color: "#e62e2e",
  });
  // Gravador: registra cada salvamento despachado, na ordem.
  const recorder = () => {
    const saved: { page: number; shapes: AnnotShape[] }[] = [];
    const save = async (page: number, shapes: AnnotShape[]) => {
      saved.push({ page, shapes });
    };
    return { saved, save };
  };

  test("troca rápida de página: marcar A, trocar para B, marcar B — A e B salvas", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    queue.finishLoad();
    // Página A marcada; antes de o debounce sair, o operador troca
    // para B e marca B. Agendar B NÃO pode sobrescrever A (era o
    // defeito: uma única pendência para o visualizador inteiro).
    queue.schedule(30, [shape(1)]);
    queue.schedule(31, [shape(2)]);
    expect(queue.pendingPages().sort((a, b) => a - b)).toEqual([30, 31]);
    // Descarga ao navegar/sair despacha todas as pendências.
    await queue.flush();
    expect(saved.map((s) => s.page).sort((a, b) => a - b)).toEqual([30, 31]);
    expect(saved.find((s) => s.page === 30)?.shapes).toEqual([shape(1)]);
    expect(saved.find((s) => s.page === 31)?.shapes).toEqual([shape(2)]);
    expect(queue.isIdle()).toBe(true);
  });

  test("debounce é por página: o timer de B não cancela o de A", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 5 });
    queue.finishLoad();
    queue.schedule(30, [shape(1)]);
    queue.schedule(31, [shape(2)]);
    await new Promise((r) => setTimeout(r, 60));
    expect(saved.map((s) => s.page).sort((a, b) => a - b)).toEqual([30, 31]);
  });

  test("reagendar a mesma página guarda só o estado mais recente dela", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    queue.finishLoad();
    queue.schedule(30, [shape(1)]);
    queue.schedule(31, [shape(2)]);
    queue.schedule(30, [shape(3), shape(4)]);
    await queue.flush();
    expect(saved.filter((s) => s.page === 30)).toEqual([
      { page: 30, shapes: [shape(3), shape(4)] },
    ]);
    expect(saved.filter((s) => s.page === 31)).toEqual([
      { page: 31, shapes: [shape(2)] },
    ]);
  });

  test("marcar antes do carregamento voltar e navegar: todas as páginas sujas salvas", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    // Carregamento ainda não voltou: marca A, navega para B, marca B.
    queue.schedule(30, [shape(1)]);
    queue.schedule(31, [shape(2)]);
    // Página vazia e intocada nunca vira suja (trava anti-apagar).
    queue.noteBeforeLoad(32, []);
    expect(queue.dirtyPages().sort((a, b) => a - b)).toEqual([30, 31]);
    // Nada sai antes de o carregamento voltar, nem na descarga.
    await queue.flush();
    expect(saved).toEqual([]);
    // Carregamento voltou com o operador na página B: A também é
    // salva, não só a página atual (era o segundo defeito).
    queue.finishLoad();
    await queue.flush();
    expect(saved.map((s) => s.page).sort((a, b) => a - b)).toEqual([30, 31]);
    expect(saved.find((s) => s.page === 30)?.shapes).toEqual([shape(1)]);
  });

  test("falha de carregamento não salva por cima; nova tentativa salva as sujas", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    queue.schedule(30, [shape(1)]);
    queue.failLoad();
    await queue.flush();
    expect(saved).toEqual([]);
    expect(queue.isLoaded).toBe(false);
    // Retry do carregamento deu certo: a página suja é salva.
    queue.finishLoad();
    await queue.flush();
    expect(saved).toEqual([{ page: 30, shapes: [shape(1)] }]);
  });

  test("salvamentos da mesma página são serializados na ordem", async () => {
    const calls: AnnotShape[][] = [];
    let releaseFirst: () => void = () => {};
    const save = (page: number, shapes: AnnotShape[]) => {
      void page;
      calls.push(shapes);
      if (calls.length === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve();
    };
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    queue.finishLoad();
    queue.schedule(30, [shape(1)]);
    const first = queue.flushPage(30);
    queue.schedule(30, [shape(2)]);
    const second = queue.flushPage(30);
    // O segundo salvamento da página espera o primeiro pousar — um
    // pedido lento nunca sobrescreve o estado mais novo.
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([[shape(1)]]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(calls).toEqual([[shape(1)], [shape(2)]]);
  });

  test("Limpar tudo cancela pendências e sujas sem despachar nada", async () => {
    const { saved, save } = recorder();
    const queue = new AnnotationSaveQueue(save, { delayMs: 60_000 });
    queue.schedule(30, [shape(1)]); // suja, antes de carregar
    queue.finishLoad();
    queue.schedule(31, [shape(2)]); // pendente, depois de carregar
    queue.cancelAll();
    await queue.flush();
    await queue.whenIdle();
    expect(saved).toEqual([]);
    expect(queue.pendingPages()).toEqual([]);
    expect(queue.dirtyPages()).toEqual([]);
  });

  test("erro ao salvar uma página não trava as outras", async () => {
    const saved: number[] = [];
    const errors: number[] = [];
    const queue = new AnnotationSaveQueue(
      async (page) => {
        if (page === 30) throw new Error("transporte");
        saved.push(page);
      },
      { delayMs: 60_000, onError: (page) => errors.push(page) },
    );
    queue.finishLoad();
    queue.schedule(30, [shape(1)]);
    queue.schedule(31, [shape(2)]);
    await queue.flush();
    expect(errors).toEqual([30]);
    expect(saved).toEqual([31]);
    expect(queue.isIdle()).toBe(true);
  });
});

describe("resíduo: marcação apagada que ressuscitava (validação do conserto da corrida)", () => {
  const shape = (x: number): AnnotShape => ({
    kind: "ellipse",
    x1: x,
    y1: 10,
    x2: x + 100,
    y2: 90,
    color: "#e62e2e",
  });
  // Espelha os dois visualizadores: lastSaved guarda o que o servidor
  // tem por página (atualizado no onSaved e semeado pelo
  // carregamento) e TODA mudança de estado passa pelo guarda único
  // syncAnnotationPageState — é esse guarda real que os testes
  // dirigem, não uma cópia dele.
  const viewer = (delayMs = 60_000) => {
    const saved: { page: number; shapes: AnnotShape[] }[] = [];
    const lastSaved = new Map<number, string>();
    const cancelled: number[] = [];
    const queue = new AnnotationSaveQueue(
      async (page, shapes) => {
        saved.push({ page, shapes });
      },
      {
        delayMs,
        onSaved: (page, shapes) =>
          lastSaved.set(page, JSON.stringify(shapes)),
        onCancel: (page) => cancelled.push(page),
      },
    );
    queue.finishLoad();
    const sync = (page: number, shapes: AnnotShape[]) =>
      syncAnnotationPageState(queue, page, shapes, lastSaved.get(page), true);
    return { saved, lastSaved, cancelled, queue, sync };
  };

  test("marcar e desfazer dentro do debounce: nada é despachado, nada ressuscita", async () => {
    const { saved, cancelled, queue, sync } = viewer();
    // Página sem marcação guardada: desenha (pendência agendada) e
    // desfaz em menos de 500 ms, voltando ao estado salvo (vazio).
    sync(30, [shape(1)]);
    expect(queue.pendingPages()).toEqual([30]);
    sync(30, []);
    // A pendência intermediária morreu — era ela que o timer
    // despachava, guardando a marcação apagada no servidor.
    expect(queue.pendingPages()).toEqual([]);
    expect(cancelled).toEqual([30]);
    await queue.flush();
    await queue.whenIdle();
    expect(saved).toEqual([]);
    expect(queue.isIdle()).toBe(true);
  });

  test("marcar e limpar a página dentro do debounce: idem, servidor continua vazio", async () => {
    const { saved, queue, sync } = viewer(5);
    sync(30, [shape(1)]);
    sync(30, []); // Limpar página logo em seguida
    // Nem o timer real do debounce despacha a marcação apagada.
    await new Promise((r) => setTimeout(r, 60));
    await queue.flush();
    expect(saved).toEqual([]);
  });

  test("segunda forma e desfazer: volta à primeira, que já estava guardada", async () => {
    const { saved, lastSaved, queue, sync } = viewer();
    // Página já tem uma forma guardada no servidor.
    lastSaved.set(30, JSON.stringify([shape(1)]));
    sync(30, [shape(1), shape(2)]); // desenha a segunda
    expect(queue.pendingPages()).toEqual([30]);
    sync(30, [shape(1)]); // desfaz dentro da janela
    expect(queue.pendingPages()).toEqual([]);
    await queue.flush();
    await queue.whenIdle();
    // Nada despachado: o servidor continua com [forma 1], igual à tela.
    expect(saved).toEqual([]);
    expect(lastSaved.get(30)).toBe(JSON.stringify([shape(1)]));
  });

  test("marcar, desfazer e desenhar de novo dentro da janela: só o estado final sai", async () => {
    const { saved, queue, sync } = viewer();
    sync(30, [shape(1)]);
    sync(30, []); // desfaz — cancela a pendência
    sync(30, [shape(2)]); // desenha outra forma
    expect(queue.pendingPages()).toEqual([30]);
    await queue.flush();
    expect(saved).toEqual([{ page: 30, shapes: [shape(2)] }]);
  });

  test("cancelar uma página não toca a pendência da outra", async () => {
    const { saved, queue, sync } = viewer();
    sync(30, [shape(1)]);
    sync(31, [shape(2)]);
    sync(30, []); // desfaz só na página 30
    expect(queue.pendingPages()).toEqual([31]);
    await queue.flush();
    expect(saved).toEqual([{ page: 31, shapes: [shape(2)] }]);
  });

  test("desfazer com salvamento já em voo: estado final pousa atrás dele", async () => {
    const calls: AnnotShape[][] = [];
    let releaseFirst: () => void = () => {};
    const lastSaved = new Map<number, string>();
    const queue = new AnnotationSaveQueue(
      (_page, shapes) => {
        calls.push(shapes);
        if (calls.length === 1) {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve();
      },
      {
        delayMs: 60_000,
        onSaved: (page, shapes) =>
          lastSaved.set(page, JSON.stringify(shapes)),
      },
    );
    queue.finishLoad();
    const sync = (shapes: AnnotShape[]) =>
      syncAnnotationPageState(queue, 30, shapes, lastSaved.get(30), true);
    sync([shape(1)]);
    const first = queue.flushPage(30); // despachado, ainda em voo
    expect(queue.isInFlight(30)).toBe(true);
    // Desfaz antes de o salvamento pousar: não dá para recolher o
    // pedido, então o estado final (vazio) entra atrás dele.
    sync([]);
    expect(queue.pendingPages()).toEqual([30]);
    // O despacho é assíncrono (cadeia da página): espera o primeiro
    // salvamento realmente sair antes de liberá-lo.
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([[shape(1)]]);
    releaseFirst();
    await first;
    await queue.flush();
    await queue.whenIdle();
    // Ordem garantida pela cadeia da página: [forma] pousa, depois
    // [] pousa — o servidor termina igual à tela (vazio).
    expect(calls).toEqual([[shape(1)], []]);
    expect(lastSaved.get(30)).toBe("[]");
  });

  test("página vazia sem linha guardada nunca chama o servidor", async () => {
    const { saved, cancelled, queue, sync } = viewer();
    // Troca de página / abertura: estado vazio igual ao salvo.
    sync(30, []);
    sync(31, []);
    expect(queue.pendingPages()).toEqual([]);
    expect(cancelled).toEqual([]);
    await queue.flush();
    expect(saved).toEqual([]);
  });

  test("antes do carregamento o guarda só registra suja, sem cancelar nem despachar", async () => {
    const saved: { page: number; shapes: AnnotShape[] }[] = [];
    const fresh = new AnnotationSaveQueue(
      async (page, shapes) => {
        saved.push({ page, shapes });
      },
      { delayMs: 60_000 },
    );
    // Carregamento ainda não voltou (loaded=false): desenha e desfaz.
    syncAnnotationPageState(fresh, 30, [shape(1)], undefined, false);
    syncAnnotationPageState(fresh, 30, [], undefined, false);
    await fresh.flush();
    expect(saved).toEqual([]);
    expect(fresh.pendingPages()).toEqual([]);
    // Trava anti-apagar intacta: a página continua registrada como
    // suja com o estado mais recente, para o fim do carregamento.
    expect(fresh.dirtyPages()).toEqual([30]);
  });
});

describe("botão morto do duplicado (conserto da validação da rodada 1)", () => {
  const dup = { health_kind: "duplicate", non_blocking: true, removable: true };
  const failed = { health_kind: "failed", non_blocking: false, removable: false };

  test("duplicado não-bloqueante nunca mostra nota de falha/retry", () => {
    expect(isNonBlockingDuplicate(dup)).toBe(true);
    expect(shouldShowReadingBackgroundNote(dup)).toBe(false);
    // Mesmo se um flag vier faltando, qualquer sinal de duplicado basta.
    expect(
      shouldShowReadingBackgroundNote({
        health_kind: "duplicate",
        non_blocking: false,
        removable: false,
      }),
    ).toBe(false);
  });

  test("falhado de verdade (sessão 16) mantém nota e retry", () => {
    expect(isNonBlockingDuplicate(failed)).toBe(false);
    expect(shouldShowReadingBackgroundNote(failed)).toBe(true);
    expect(shouldShowReadingBackgroundNote(null)).toBe(true);
    expect(shouldShowReadingBackgroundNote(undefined)).toBe(true);
  });
});

// --- standalone tab + viewer at phone width ---------------------------------------

describe("aba avulsa e visualizador em 390px", () => {
  const ready = (page: number, total: number) =>
    buildStandaloneFolhaHtml({
      status: "ready",
      sessionId: 19,
      documentId: 19,
      page,
      docName: "UNIFILAR GERADORES.pdf",
      totalPages: total,
      image: "AAAA",
    });

  test("página escrita é scriptless (botões ligados pelo opener)", () => {
    const html = ready(30, 130);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onclick");
    expect(html).toContain('id="btn-prev"');
    expect(html).toContain('id="btn-next"');
    expect(html).toContain('id="btn-close"');
    expect(html).toContain("Página 30 de 130 do caderno");
  });

  test("contrato de largura de celular: viewport, wrap, alvos 44px", () => {
    const html = ready(30, 130);
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(html).toContain("flex-wrap:wrap");
    expect(html).toContain("min-height:44px");
    // Rodada 2, item 4: cores da aba avulsa com alvo real de 44x44.
    expect(html).toContain("button.swatch { width:44px; height:44px;");
    expect(html).not.toContain("width:26px");
    expect(html).toContain('id="btn-clear-all"');
    expect(html).toContain("guardadas no servidor");
    expect(html).toContain("max-width:100%");
    expect(html).toContain("overflow:hidden");
  });

  test("limites de navegação: primeira e última página", () => {
    expect(ready(1, 130)).toContain(
      'id="btn-prev" aria-disabled="true"',
    );
    expect(ready(130, 130)).toContain(
      'id="btn-next" class="next" aria-disabled="true"',
    );
    expect(ready(30, 130)).not.toContain(
      'id="btn-prev" aria-disabled="true"',
    );
  });

  test("pan/zoom nunca arrasta a folha para fora de alcance", () => {
    const clamped = clampPanZoom(
      { scale: 10, tx: 99999, ty: -99999 },
      390,
      300,
      390,
      300,
    );
    expect(clamped.scale).toBeLessThanOrEqual(4);
    expect(Number.isFinite(clamped.tx)).toBe(true);
    expect(Number.isFinite(clamped.ty)).toBe(true);
    expect(PAN_ZOOM_FIT).toEqual({ scale: 1, tx: 0, ty: 0 });
  });
});

// --- rodada 3, item 7: histórico (busca/filtro/paginação) -------------------

describe("histórico: busca, filtro e paginação (rodada 3)", () => {
  const session = {
    title: "Baixa pressão de óleo na UHLM",
    documentNames: ["UNIFILAR GERADORES.pdf"],
    turnTexts: [
      "Está sinalizando no supervisório baixa pressão",
      "Painel PCPG1, coluna 2, FL47/EL p.49",
    ],
  };

  test("busca por alarme ignora acento e caixa, todos os termos", () => {
    expect(sessionMatchesHistorySearch(session, "pressao uhlm")).toBe(true);
    expect(sessionMatchesHistorySearch(session, "PRESSÃO")).toBe(true);
    expect(sessionMatchesHistorySearch(session, "pressao inexistente")).toBe(false);
    expect(sessionMatchesHistorySearch(session, "")).toBe(true);
  });

  test("busca por painel e por nome do desenho", () => {
    expect(sessionMatchesHistorySearch(session, "pcpg1")).toBe(true);
    expect(sessionMatchesHistorySearch(session, "unifilar geradores")).toBe(true);
    expect(sessionMatchesHistorySearch(session, "qdcc")).toBe(false);
  });

  test("filtro por estado, duplicado é filtro próprio", () => {
    const completeWithDup = { healthKind: "complete", hasDuplicate: true };
    expect(sessionMatchesHistoryHealth(completeWithDup, "all")).toBe(true);
    expect(sessionMatchesHistoryHealth(completeWithDup, "complete")).toBe(true);
    expect(sessionMatchesHistoryHealth(completeWithDup, "duplicate")).toBe(true);
    expect(sessionMatchesHistoryHealth(completeWithDup, "failed")).toBe(false);
    expect(
      sessionMatchesHistoryHealth({ healthKind: "failed", hasDuplicate: false }, "duplicate"),
    ).toBe(false);
  });

  test("paginação além de 50 sessões, sem perder nem repetir", () => {
    const items = Array.from({ length: 73 }, (_, i) => i + 1);
    const p1 = paginateHistory(items, 0, 20);
    const p2 = paginateHistory(items, p1.nextOffset ?? 0, 20);
    const p3 = paginateHistory(items, p2.nextOffset ?? 0, 20);
    const p4 = paginateHistory(items, p3.nextOffset ?? 0, 20);
    expect(p1.total).toBe(73);
    expect(p1.hasMore).toBe(true);
    expect(p4.page).toEqual(items.slice(60));
    expect(p4.hasMore).toBe(false);
    expect(p4.nextOffset).toBeNull();
    const all = [...p1.page, ...p2.page, ...p3.page, ...p4.page];
    expect(all).toEqual(items);
  });
});

// --- rodada 3, item 7: exportação --------------------------------------------

const TINY_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAAQABADAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==";

function exportInput(): DiagnosisExportInput {
  return {
    sessionId: 19,
    sessionTitle: "Baixa pressão de óleo na UHLM",
    exportedAt: "2026-12-21T16:30:00.000Z",
    question: "Está sinalizando baixa pressão de óleo na UHLM",
    focusLabel: "Foco: multímetro",
    diagnosisCreatedAt: "2026-12-20T13:00:00.000Z",
    markdown: COMPLETE_DIAGNOSIS,
    documents: [{ id: 19, name: "UNIFILAR GERADORES.pdf", pageCount: 130 }],
    citations: [
      {
        label: "FL47/EL, p.49",
        docId: 19,
        docName: "UNIFILAR GERADORES.pdf",
        page: 49,
        fl: 47,
      },
    ],
    ambiguousCitations: [
      {
        label: "FL62",
        candidates: [
          { docId: 19, docName: "UNIFILAR GERADORES.pdf", page: 64 },
          { docId: 20, docName: "QDCC.pdf", page: 12 },
        ],
        fl: 62,
      },
    ],
    markedPages: [
      { docId: 19, docName: "UNIFILAR GERADORES.pdf", page: 49, shapeCount: 2 },
    ],
  };
}

describe("exportação do diagnóstico (rodada 3)", () => {
  test("citações extraídas: resolvida com documento/página/FL, ambígua sem chute", () => {
    const docs = [
      { id: 14, name: "caderno-a.pdf", pageCount: 100 },
      { id: 15, name: "caderno-b.pdf", pageCount: 100 },
    ];
    const readings = [
      { document_id: 14, blocks: ["**p.49 FL47:** drenagem"] },
      { document_id: 15, blocks: ["**p.20 FL47:** outro painel"] },
    ];
    const ctx: FolhaLinkContext = {
      sessionId: 15,
      documents: docs,
      flMap: buildFlMap(docs, readings, []),
      flCandidates: buildFlCandidates(docs, readings, []),
    };
    const out = extractFolhaCitations(
      "Ver FL47.\n\nConfira a página 49 do caderno-a.",
      ctx,
    );
    expect(out.ambiguous).toHaveLength(1);
    expect(out.ambiguous[0]?.candidates).toHaveLength(2);
    expect(out.resolved.some((c) => c.page === 49)).toBe(true);
  });

  test("texto exportado declara sessão, datas, desenho, citações e marcações", () => {
    const text = buildDiagnosisExportText(exportInput());
    expect(text).toContain("Sessão: 19");
    expect(text).toContain("Exportado em:");
    expect(text).toContain("Diagnóstico salvo em:");
    expect(text).toContain("UNIFILAR GERADORES.pdf (130 páginas)");
    expect(text).toContain("página 49 (FL47)");
    expect(text).toContain("citação ambígua");
    expect(text).toContain("Nenhum destino foi chutado");
    expect(text).toContain("2 marcações");
    expect(text).toContain("DIAGNÓSTICO COMPLETO");
    expect(text).toContain("[CONFIRMADO NO DESENHO]");
  });

  test("nome do arquivo carrega sessão e data da exportação", () => {
    expect(
      diagnosisExportFilename(
        { sessionId: 19, exportedAt: "2026-12-21T16:30:00" },
        "pdf",
      ),
    ).toBe("hydrodiag-sessao-19-diagnostico-20261221-1630.pdf");
  });

  test("PDF válido: cabeçalho, xref apontando certo, imagem DCT embutida", () => {
    const pdf = buildDiagnosisPdf(exportInput(), [
      {
        docId: 19,
        docName: "UNIFILAR GERADORES.pdf",
        page: 49,
        fl: 47,
        marked: true,
        shapeCount: 2,
        dataBase64: TINY_JPEG_B64,
      },
      {
        docId: 19,
        docName: "UNIFILAR GERADORES.pdf",
        page: 64,
        fl: 62,
        marked: false,
        shapeCount: 0,
        dataBase64: null,
      },
    ]);
    const head = new TextDecoder("latin1").decode(pdf.slice(0, 8));
    expect(head.startsWith("%PDF-1.4")).toBe(true);
    const whole = new TextDecoder("latin1").decode(pdf);
    expect(whole).toContain("/DCTDecode");
    expect(whole).toContain("IMAGEM NÃO DISPONÍVEL");
    expect(whole.trimEnd().endsWith("%%EOF")).toBe(true);
    const startxref = Number(/startxref\n(\d+)/.exec(whole)?.[1]);
    expect(whole.slice(startxref, startxref + 4)).toBe("xref");
    expect(jpegSize(new Uint8Array(Buffer.from(TINY_JPEG_B64, "base64")))).toEqual({
      width: 16,
      height: 16,
    });
  });

  test("acentos pt-BR sobrevivem na codificação do PDF e a quebra de linha respeita o limite", () => {
    const bytes = encodeWinAnsi("pressão — óleo çãõ");
    expect(bytes).toContain(0xe3); // ã
    expect(bytes).toContain(0x97); // —
    const wrapped = wrapExportLine("palavra ".repeat(30).trim(), 40);
    expect(wrapped.every((l) => l.length <= 40)).toBe(true);
    expect(wrapped.join(" ")).toContain("palavra");
  });
});

// --- rodada 3, item 8: páginas do PDF no chat --------------------------------

describe("escolha de páginas do PDF no chat (rodada 3)", () => {
  test("padrão são as primeiras páginas, dentro do limite visível", () => {
    expect(defaultChatPages(100)).toEqual([1, 2, 3, 4]);
    expect(defaultChatPages(2)).toEqual([1, 2]);
    expect(CHAT_ATTACHMENT_PAGE_LIMIT).toBe(4);
  });

  test("página 32 é escolhível; quinta página é recusada sem perder a escolha", () => {
    const with32 = toggleChatPage([1, 2, 3], 32, 100);
    expect(with32.selected).toEqual([1, 2, 3, 32]);
    expect(with32.error).toBeNull();
    const fifth = toggleChatPage(with32.selected, 40, 100);
    expect(fifth.selected).toEqual([1, 2, 3, 32]);
    expect(fifth.error).toContain("no máximo 4 páginas");
    const off = toggleChatPage(with32.selected, 32, 100);
    expect(off.selected).toEqual([1, 2, 3]);
  });

  test("campo de páginas: simples, lista e intervalo", () => {
    expect(parseChatPageSelection("32", 100).pages).toEqual([32]);
    expect(parseChatPageSelection("30, 32", 100).pages).toEqual([30, 32]);
    expect(parseChatPageSelection("30-33", 100).pages).toEqual([30, 31, 32, 33]);
    expect(parseChatPageSelection("33, 30-31, 30", 100).pages).toEqual([30, 31, 33]);
  });

  test("campo de páginas: erros nomeados em português, nada chutado", () => {
    expect(parseChatPageSelection("", 100).error).toContain("Digite as páginas");
    expect(parseChatPageSelection("abc", 100).error).toContain("Não entendi");
    expect(parseChatPageSelection("101", 100).error).toContain("não existe");
    expect(parseChatPageSelection("30-35", 100).error).toContain("no máximo 4");
    expect(parseChatPageSelection("33-30", 100).error).toContain("invertido");
  });

  test("erros do chat em português, sem texto cru de transporte", () => {
    const transport = friendlyChatError(new Error("read ECONNRESET"));
    expect(transport).toContain("falha de comunicação");
    expect(transport).not.toContain("ECONNRESET");
    expect(friendlyChatError(new Error("Web artifact inference timed out"))).toContain(
      "demorou além do limite",
    );
    expect(
      friendlyChatError(new Error("Could not confirm the result, reload to check")),
    ).toContain("pode ter sido salva mesmo assim");
    const authored = "Faça primeiro um diagnóstico nesta sessão para iniciar a conversa.";
    expect(friendlyChatError(new Error(authored))).toBe(authored);
    expect(friendlyChatError(new Error("something entirely unexpected"))).not.toContain(
      "unexpected",
    );
  });

  test("erro de anexo no chat não vaza detalhe técnico", () => {
    const described =
      "Não foi possível ler “caderno.pdf”. Detalhe técnico: TypeError: boom at worker";
    const friendly = friendlyChatAttachError(described, "caderno.pdf");
    expect(friendly).not.toContain("TypeError");
    expect(friendly).toContain("Passo 1");
    const password = "“caderno.pdf” está protegido por senha. Envie a versão sem senha do caderno.";
    expect(friendlyChatAttachError(password, "caderno.pdf")).toBe(password);
  });
});

// --- rodada 3, item 9: cópia offline ------------------------------------------

describe("cópia offline de leitura (rodada 3)", () => {
  const folha = (page: number, sessionId = 19): OfflineFolhaCopy => ({
    sessionId,
    documentId: 19,
    docName: "UNIFILAR GERADORES.pdf",
    page,
    totalPages: 130,
    dataBase64: TINY_JPEG_B64,
    shapes: [],
    savedAt: "2026-12-21T16:30:00.000Z",
  });

  test("diagnóstico novo mantém folhas da mesma sessão e descarta as de outra", () => {
    let copy = emptyOfflineCopy("2026-12-21T16:00:00.000Z");
    copy = mergeOfflineFolha(copy, folha(30, 19));
    copy = mergeOfflineFolha(copy, folha(10, 18));
    copy = mergeOfflineDiagnosis(copy, {
      sessionId: 19,
      sessionTitle: "Baixa pressão",
      question: "Baixa pressão?",
      focusLabel: null,
      markdown: COMPLETE_DIAGNOSIS,
      diagnosisCreatedAt: "2026-12-20T13:00:00.000Z",
      documents: [{ id: 19, name: "UNIFILAR GERADORES.pdf", pageCount: 130 }],
      savedAt: "2026-12-21T16:31:00.000Z",
    });
    expect(copy.folhas.map((f) => f.page)).toEqual([30]);
    expect(copy.diagnosis?.sessionId).toBe(19);
  });

  test("folha reconsultada substitui a antiga e o teto descarta as mais velhas", () => {
    let copy = emptyOfflineCopy("2026-12-21T16:00:00.000Z");
    for (let page = 1; page <= 15; page++) {
      copy = mergeOfflineFolha(copy, folha(page));
    }
    expect(copy.folhas).toHaveLength(12);
    expect(copy.folhas[0]?.page).toBe(4);
    copy = mergeOfflineFolha(copy, folha(15));
    expect(copy.folhas.filter((f) => f.page === 15)).toHaveLength(1);
    expect(copy.folhas[copy.folhas.length - 1]?.page).toBe(15);
  });

  test("cópia corrompida ou estranha valida para null, nunca tela quebrada", () => {
    expect(validateOfflineCopy(null)).toBeNull();
    expect(validateOfflineCopy({ version: 2 })).toBeNull();
    expect(validateOfflineCopy("texto")).toBeNull();
    expect(
      validateOfflineCopy({ version: 1, diagnosis: null, folhas: [], updatedAt: "x" }),
    ).toBeNull();
    let copy = mergeOfflineFolha(null, folha(30));
    copy = mergeOfflineDiagnosis(copy, {
      sessionId: 19,
      sessionTitle: "Baixa pressão",
      question: "Baixa pressão?",
      focusLabel: null,
      markdown: COMPLETE_DIAGNOSIS,
      diagnosisCreatedAt: "2026-12-20T13:00:00.000Z",
      documents: [],
      savedAt: "2026-12-21T16:31:00.000Z",
    });
    const roundTrip = validateOfflineCopy(JSON.parse(JSON.stringify(copy)));
    expect(roundTrip?.diagnosis?.sessionId).toBe(19);
    expect(roundTrip?.folhas).toHaveLength(1);
    const tampered = JSON.parse(JSON.stringify(copy)) as Record<string, unknown>;
    (tampered.folhas as Record<string, unknown>[])[0]!.dataBase64 = "não é base64!!";
    expect(validateOfflineCopy(tampered)?.folhas).toHaveLength(0);
  });
});

// --- correções pontuais pós-rodada 3 (v64) -----------------------------------
//
// As bordas que a auditoria de validação da rodada 3 achou: PDF do
// chat acima do teto de renderização apresentado com total falso;
// folha da aba avulsa fora da cópia offline; debounce offline
// cancelado ao sair rápido; folha de outra sessão misturada na
// cópia; savedAt inválido quebrando a formatação de data.

describe("chat com PDF acima de 200 páginas (correções pontuais)", () => {
  test("total real e teto de escolha declarados, nunca total falso", () => {
    expect(describeChatPdfPages(250, 200)).toBe(
      "PDF · 250 páginas · escolha disponível nas primeiras 200 páginas",
    );
    expect(describeChatPdfPages(130, 130)).toBe("PDF · 130 páginas");
    expect(describeChatPdfPages(1, 1)).toBe("PDF · 1 página");
  });

  test("página 230 de 250 existe — erro diz o teto, não 'não existe'", () => {
    const parsed = parseChatPageSelection("230", 250, 200);
    expect(parsed.pages).toEqual([]);
    expect(parsed.error).toContain("A página 230 existe");
    expect(parsed.error).toContain("250 páginas");
    expect(parsed.error).toContain("primeiras 200 páginas");
    expect(parsed.error).not.toContain("não existe");
    const toggled = toggleChatPage([1, 2, 3], 230, 250, 200);
    expect(toggled.selected).toEqual([1, 2, 3]);
    expect(toggled.error).toContain("existe");
    expect(toggled.error).not.toContain("não existe");
  });

  test("página além do total real continua 'não existe', com o total real", () => {
    const parsed = parseChatPageSelection("251", 250, 200);
    expect(parsed.error).toContain("não existe neste PDF (250 páginas)");
    const range = parseChatPageSelection("198-201", 250, 200);
    expect(range.error).toContain("A página 201 existe");
    expect(range.error).not.toContain("não existe");
  });

  test("dentro do teto, escolha segue igual: limite de 4 e só as escolhidas", () => {
    expect(parseChatPageSelection("197-200", 250, 200).pages).toEqual([
      197, 198, 199, 200,
    ]);
    expect(parseChatPageSelection("1-5", 250, 200).error).toContain(
      "no máximo 4",
    );
    expect(toggleChatPage([200], 199, 250, 200).selected).toEqual([199, 200]);
  });
});

describe("cópia offline: bordas (correções pontuais)", () => {
  const folha = (page: number, sessionId = 19): OfflineFolhaCopy => ({
    sessionId,
    documentId: 19,
    docName: "UNIFILAR GERADORES.pdf",
    page,
    totalPages: 130,
    dataBase64: TINY_JPEG_B64,
    shapes: [],
    savedAt: "2026-12-21T16:30:00.000Z",
  });
  const diagnosis = (sessionId = 19) => ({
    sessionId,
    sessionTitle: "Baixa pressão",
    question: "Baixa pressão?",
    focusLabel: null,
    markdown: COMPLETE_DIAGNOSIS,
    diagnosisCreatedAt: "2026-12-20T13:00:00.000Z",
    documents: [{ id: 19, name: "UNIFILAR GERADORES.pdf", pageCount: 130 }],
    savedAt: "2026-12-21T16:31:00.000Z",
  });

  test("folha de outra sessão não entra na cópia do diagnóstico guardado", () => {
    let copy: OfflineCopy = mergeOfflineDiagnosis(null, diagnosis(19));
    copy = mergeOfflineFolha(copy, folha(30, 19));
    const before = copy;
    copy = mergeOfflineFolha(copy, folha(10, 16));
    expect(copy).toBe(before);
    expect(copy.folhas.map((f) => f.page)).toEqual([30]);
    expect(copy.diagnosis?.sessionId).toBe(19);
  });

  test("sem diagnóstico, a primeira folha define a sessão e outra não mistura", () => {
    let copy = mergeOfflineFolha(null, folha(30, 19));
    copy = mergeOfflineFolha(copy, folha(10, 16));
    expect(copy.folhas.map((f) => f.sessionId)).toEqual([19]);
    // Abrir o diagnóstico da outra sessão troca a cópia inteira.
    copy = mergeOfflineDiagnosis(copy, diagnosis(16));
    expect(copy.folhas).toEqual([]);
    copy = mergeOfflineFolha(copy, folha(10, 16));
    expect(copy.folhas.map((f) => f.page)).toEqual([10]);
  });

  test("cópia já misturada no armazenamento é limpa na leitura", () => {
    const mixed = {
      version: 1,
      diagnosis: diagnosis(19),
      folhas: [folha(30, 19), folha(10, 16)],
      updatedAt: "2026-12-21T16:31:00.000Z",
    };
    const validated = validateOfflineCopy(
      JSON.parse(JSON.stringify(mixed)),
    );
    expect(validated?.folhas.map((f) => f.page)).toEqual([30]);
  });

  test("savedAt inválido: diagnóstico cai com graça, folha ruim é descartada", () => {
    expect(isValidOfflineDate("2026-12-21T16:30:00.000Z")).toBe(true);
    expect(isValidOfflineDate("não é data")).toBe(false);
    expect(isValidOfflineDate("")).toBe(false);
    expect(isValidOfflineDate(123)).toBe(false);
    const badDiagnosis = {
      version: 1,
      diagnosis: { ...diagnosis(19), savedAt: "lixo" },
      folhas: [],
      updatedAt: "2026-12-21T16:31:00.000Z",
    };
    expect(validateOfflineCopy(badDiagnosis)).toBeNull();
    const badCreated = {
      version: 1,
      diagnosis: { ...diagnosis(19), diagnosisCreatedAt: "32/13/2026" },
      folhas: [folha(30, 19)],
      updatedAt: "2026-12-21T16:31:00.000Z",
    };
    expect(validateOfflineCopy(badCreated)).toBeNull();
    const badFolha = {
      version: 1,
      diagnosis: diagnosis(19),
      folhas: [folha(30, 19), { ...folha(31, 19), savedAt: "ontem" }],
      updatedAt: "também lixo",
    };
    const validated = validateOfflineCopy(
      JSON.parse(JSON.stringify(badFolha)),
    );
    expect(validated?.folhas.map((f) => f.page)).toEqual([30]);
    // updatedAt corrompido é recalculado de uma data válida.
    expect(isValidOfflineDate(validated?.updatedAt)).toBe(true);
    expect(() =>
      new Intl.DateTimeFormat("pt-BR").format(
        new Date(validated?.updatedAt ?? ""),
      ),
    ).not.toThrow();
  });

  test("descarga ao sair/navegar: flush antes do debounce despacha a folha", async () => {
    const saved: OfflineFolhaCopy[] = [];
    const queue = new OfflineFolhaSaveQueue(async (f) => {
      saved.push(f);
    }, 60_000);
    queue.schedule(19, 19, 30, async () => folha(30));
    expect(queue.hasPending(19, 19, 30)).toBe(true);
    // Sair/trocar de página em seguida, sem esperar os 900 ms.
    await queue.flush();
    expect(saved.map((f) => f.page)).toEqual([30]);
    expect(queue.hasPending()).toBe(false);
  });

  test("agendar a página B nunca cancela a pendência da A", async () => {
    const saved: number[] = [];
    const queue = new OfflineFolhaSaveQueue(async (f) => {
      saved.push(f.page);
    }, 60_000);
    queue.schedule(19, 19, 30, async () => folha(30));
    queue.schedule(19, 19, 31, async () => folha(31));
    await queue.flush();
    expect(saved).toEqual([30, 31]);
  });

  test("reagendar a mesma página grava só o estado mais recente dela", async () => {
    const saved: OfflineFolhaCopy[] = [];
    const queue = new OfflineFolhaSaveQueue(async (f) => {
      saved.push(f);
    }, 60_000);
    queue.schedule(19, 19, 30, async () => folha(30));
    queue.schedule(19, 19, 30, async () => ({
      ...folha(30),
      savedAt: "2026-12-21T16:32:00.000Z",
    }));
    await queue.flush();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.savedAt).toBe("2026-12-21T16:32:00.000Z");
  });

  test("debounce despacha sozinho e falha de escrita não quebra a fila", async () => {
    const saved: number[] = [];
    let failFirst = true;
    const queue = new OfflineFolhaSaveQueue(async (f) => {
      if (failFirst) {
        failFirst = false;
        throw new Error("armazenamento cheio");
      }
      saved.push(f.page);
    }, 5);
    queue.schedule(19, 19, 30, async () => folha(30));
    queue.schedule(19, 19, 31, async () => folha(31));
    await new Promise((r) => setTimeout(r, 40));
    expect(saved).toEqual([31]);
    expect(queue.hasPending()).toBe(false);
  });

  test("folha da aba avulsa entra na cópia pela mesma fila e merge", async () => {
    // A aba avulsa (wireStandaloneFolhaTab) agenda na mesma
    // OfflineFolhaSaveQueue com saveOfflineFolha; aqui o save é o
    // merge puro, provando que a folha consultada fora do
    // visualizador interno pousa na cópia do diagnóstico certo.
    let copy: OfflineCopy | null = mergeOfflineDiagnosis(
      null,
      diagnosis(19),
    );
    const queue = new OfflineFolhaSaveQueue(async (f) => {
      copy = mergeOfflineFolha(copy, f);
    }, 60_000);
    queue.schedule(19, 19, 30, async () => folha(30));
    await queue.flush();
    expect(copy?.folhas.map((f) => f.page)).toEqual([30]);
    expect(copy?.diagnosis?.sessionId).toBe(19);
  });
});
