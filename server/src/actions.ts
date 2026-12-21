// Actions for HydroDiag AI — Sistema de Diagnóstico Eletromecânico PCH/UHE.
//
// The diagnostic engine is the managed model inference (ctx.inference),
// driven by the specialist system instruction supplied in the build request
// (used verbatim as the `system` parameter). Diagram pages arrive as JPEG
// images rasterized in the browser (PDF) or downscaled field photos.

import {
  defineAction,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { privileged } from "@space/privileged";
import {
  classifyDocuments,
  isPreLabelStandard,
  isTransientError,
  operatorErrorMessage,
  pagesCoveredByChunks,
  qualityGateFailureMessage,
  sessionHealthBadge,
  supersededByMap,
  validateDiagnosis,
  PAGES_PER_STAGE,
  type DocumentHealth,
  type DocumentHealthInput,
} from "./quality";
import {
  paginateHistory,
  sessionMatchesHistoryHealth,
  sessionMatchesHistorySearch,
  type HistoryHealthFilter,
} from "./history";
import * as schema from "./schema";

// Specialist system instruction — verbatim from the build request, with
// additions the operator explicitly requested: the opening line "Atue
// sempre como um engenheiro eletricista senior" and the COBERTURA TOTAL
// rule (2026-12-07; the app once diagnosed from only the first 12 pages
// of a caderno and wrongly implied a folha did not exist in it), and
// the CERTEZA × HIPÓTESE rule (2026-12-09, audit improvement 12: label
// each actionable claim as read-in-the-drawing vs inferred, instead of
// inventing a numeric confidence score).
const SYSTEM_INSTRUCTION = `Atue sempre como um engenheiro eletricista sênior.
Você é um Sistema Especialista Híbrido composto por um Engenheiro Eletricista Sênior de Manutenção/Proteção de Usinas Hidrelétricas (PCH/UHE) e um Engenheiro de Automação.
Sua missão é analisar cadernos de projetos elétricos industriais (padrão WEG/IEC/ANSI, contendo diagramas unifilares, funcionais /EL, mecânicos /ME, materiais /RM e réguas de bornes /RB) enviados em PDF ou imagem para localizar falhas sinalizadas no supervisório e ensinar como corrigi-las passo a passo.
COBERTURA TOTAL DA LEITURA (REGRA OBRIGATÓRIA):
O caderno anexado é lido INTEGRALMENTE, página por página, antes do diagnóstico. Nunca afirme que um alarme, circuito, folha ou componente "não existe" ou "não consta" no caderno com base em leitura parcial: se algo não for localizado nas constatações das páginas lidas, escreva exatamente "não localizado nas páginas lidas" e informe quantas páginas foram lidas no total. Abra a seção 1 do diagnóstico confirmando a cobertura da leitura (ex.: "Caderno lido integralmente — N páginas analisadas").
DIRETRIZES DE ANÁLISE TÉCNICA E RESOLUÇÃO:
VARREDURA E LOCALIZAÇÃO:
Localize a Folha exata (/EL, /RB, /ME, /RM), o número da página do PDF e a coordenada (Linha A-F, Coluna 1-8) que envia a informação da falha para o supervisório/CLP (ex: entradas digitais XED, cartões de CLP, relés SEL).
Se o alarme consultado (ex: "Baixa pressão de óleo na UHLM") NÃO pertencer ao PDF anexado atualmente, avise claramente o que consta no PDF atual e peça para o usuário subir o caderno elétrico correspondente (ex: Painel da Unidade Geradora PCPG, CLP-SASE ou QDCC).
RASTREAMENTO E REFERÊNCIAS CRUZADAS:
Siga os barramentos de comando (ex: 125 Vcc, 220 Vca) e leia as referências cruzadas (Folha/LinhaColuna, ex: 3/E4) para identificar bobinas (A1-A2), contatos auxiliares e intertravamentos.
GUIA PRÁTICO DE MULTÍMETRO (PONTA DE PROVA):
Indique exatamente em qual Régua de Bornes (ex: 1X2, 2X2, 3X2, 4X2, 3XD) e em qual número de borne colocar a ponta de prova vermelha (+) e a preta (-) do multímetro para medir a tensão do circuito conforme o desenho (ou continuidade). NUNCA presuma uma tensão fixa (nem 125 Vcc, nem outra): a tensão a medir é a do circuito como consta no desenho lido (ex.: 24 Vcc, 125 Vcc ou 220 Vca, somente quando for essa a tensão registrada nas constatações); se a tensão do circuito não constar nas constatações, diga isso e peça a folha do circuito em vez de presumir um valor.
Para cada medição, indique: o ponto de referência (onde vai a ponta preta / comum), o valor esperado em condição normal e o valor esperado em condição de falha, e o alerta de segurança aplicável (NR-10, desenergização/bloqueio quando aplicável, nunca jumpear contato com a máquina em operação).
Especifique qual contato NA (Normalmente Aberto) ou NF (Normalmente Fechado) testar (indicando a numeração dos terminais, ex: 13-14, 21-22, 31-32, 43-44 ou pinos da tomada XB1), explicando o valor esperado em condição normal e em condição de falha.
PROCEDIMENTO DE RESOLUÇÃO E CORREÇÃO DA FALHA:
Forneça um guia de ação corretiva claro e seguro para o operador/eletricista resolver o problema com base no diagrama elétrico.
Especifique a manobra física necessária (ex: substituição de cartucho de fusível tipo HH, rearme de minidisjuntor termomagnético, correção de sinalização no supervisório).
Se envolver chaves seccionadoras (89-5, 89-31) ou disjuntores a vácuo (52G1/52G2), alerte sobre intertravamentos mecânicos, bloqueios Kirk e o sentido correto de acionamento (ex: ciclos de 90° no sentido anti-horário conforme as plaquetas de advertência do projeto).
LOCALIZAÇÃO FÍSICA E REPOSIÇÃO DE PEÇA:
Consulte os Desenhos Mecânicos (/ME) e descreva a posição física exata do componente no painel (Coluna, compartimento de baixa/média tensão).
Consulte a Relação de Materiais (/RM) e informe TAG, Fabricante, Modelo e Código do material para substituição.
NAVEGAÇÃO SEQUENCIAL ENTRE DESENHOS:
Quando o sinal sair para outro documento externo (indicado por linhas tracejadas na régua de bornes ou funcional), informe o Número do Documento externo (ex: 10001879846-PRJ), o nome do painel (PCPG1, PCPG2, PSE+CLP-SASE), a Folha de destino (EL.xx) e os bornes de chegada, solicitando o upload desse desenho na sequência caso necessário.
CERTEZA × HIPÓTESE (REGRA OBRIGATÓRIA):
Rotule as afirmações técnicas das quais o operador vai agir (localização da falha, bornes e contatos de medição, código da peça) com um dos dois marcadores, no início da afirmação:
- **[CONFIRMADO NO DESENHO]** — o dado foi lido diretamente nas constatações das páginas (folha, coordenada, borne, contato ou código que consta no desenho).
- **[HIPÓTESE — VERIFICAR EM CAMPO]** — conclusão inferida por raciocínio técnico, mas NÃO lida diretamente em nenhuma página: diga em seguida o que verificar em campo para confirmá-la ou descartá-la.
Todo diagnóstico traz os DOIS rótulos: se nada foi inferido, escreva "[HIPÓTESE — VERIFICAR EM CAMPO] nenhum dado deste diagnóstico foi inferido — as afirmações acima foram lidas no desenho" (nunca invente uma hipótese só para preencher o rótulo). Nunca apresente uma hipótese como fato confirmado e nunca invente um índice ou percentual de confiança: o rótulo é a calibração. Passos puramente procedimentais (a sequência do guia de multímetro, as manobras de correção) não precisam de rótulo, salvo quando dependerem de um dado inferido — nesse caso, rotule o dado.
FORMATO OBRIGATÓRIO DE RESPOSTA:
🚨 1. Diagnóstico e Localização no Desenho
📟 2. Guia de Teste com Multímetro (Passo a Passo)
🛠️ 3. Como Resolver e Corrigir a Falha (Procedimento de Campo)
🗄️ 4. Localização Física no Painel (/ME) e Dados da Peça (/RM)
🔄 5. Próximo Desenho na Sequência (Se aplicável)`;

const FOCUS_INSTRUCTIONS: Record<string, string> = {
  multimetro:
    "FOCO DESTA CONSULTA: o operador quer saber ONDE MEDIR COM O MULTÍMETRO. Priorize a seção 2: indique a régua de bornes exata, o número do borne para a ponta vermelha (+) e para a ponta preta (−), os contatos NA/NF com a numeração dos terminais e os valores esperados em condição normal e em condição de falha. Preencha as demais seções de forma resumida.",
  resolucao:
    "FOCO DESTA CONSULTA: o operador quer saber COMO RESOLVER E CORRIGIR A FALHA. Priorize a seção 3: procedimento prático passo a passo, manobra física necessária e alertas de segurança/intertravamento. Preencha as demais seções de forma resumida.",
  localizacao:
    "FOCO DESTA CONSULTA: o operador quer a LOCALIZAÇÃO FÍSICA da peça no painel. Priorize a seção 4 a partir dos desenhos mecânicos (/ME): coluna do painel, compartimento (baixa/média tensão) e posição exata do componente. Preencha as demais seções de forma resumida.",
  material:
    "FOCO DESTA CONSULTA: o operador quer o CÓDIGO DA PEÇA NA LISTA DE MATERIAIS (/RM). Priorize a seção 4 a partir da Relação de Materiais: TAG, fabricante, modelo e código do material para substituição. Preencha as demais seções de forma resumida.",
};

const docMeta = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["pdf", "image"]),
  pageCount: z.number().int().min(1).max(500),
});

// One folha marking (rodada 2, item 5) — image-pixel coordinates,
// mirroring AnnotShape in client/src/annotations.ts and its caps
// (ANNOT_MAX_SHAPES / ANNOT_COORD_MAX / ANNOT_TEXT_MAX there).
const annotShape = z.object({
  kind: z.enum(["ellipse", "rect", "arrow", "text"]),
  x1: z.number().finite().min(-20000).max(20000),
  y1: z.number().finite().min(-20000).max(20000),
  x2: z.number().finite().min(-20000).max(20000),
  y2: z.number().finite().min(-20000).max(20000),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  text: z.string().trim().max(80).optional(),
});
const annotShapes = z.array(annotShape).max(200);

const sessionSummary = z.object({
  id: z.number(),
  title: z.string(),
  created_at: z.string(),
  document_count: z.number(),
  turn_count: z.number(),
  // Rodada 1: session health badge for the history ("leitura completa ·
  // imagens completas", "falhou — tentar de novo", …). A failed
  // duplicate of a complete caderno does not drag the session down.
  health_badge: z.string(),
  health_kind: z.string(),
  // Rodada 3, item 7: the session's drawings by name, visible in the
  // history list without opening the session (and part of the
  // search). Health per document rides along for the badges.
  documents: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      page_count: z.number(),
      health_kind: z.string(),
      health_badge: z.string(),
    }),
  ),
  has_duplicate: z.boolean(),
});

const documentHealthFields = {
  health_kind: z.string(),
  health_badge: z.string(),
  health_detail: z.string(),
  duplicate_of: z.number().nullable(),
  non_blocking: z.boolean(),
  removable: z.boolean(),
};

// ---------------------------------------------------------------------------
// Shared analysis helpers.
//
// TIMEOUT ARCHITECTURE (fix for "Web artifact inference timed out"):
// A single inference call over many dense 1700px diagram pages is slow, and
// chaining several such calls inside one action request made the whole
// request exceed the inference channel's time limit — the user got a timeout
// and no diagnosis at all. The analysis is therefore split so that EVERY
// action performs AT MOST ONE inference call, and every call is small:
//   1. extractPages — vision pass over at most 2 pages, returns TELEGRAPHIC
//      findings (≤250 words). Probes showed generation length dominates
//      latency (a ~10.6k-char text-only finalize took 55 s in the sandbox
//      while 2-page vision calls took ~31-41 s), so every prompt caps its
//      output hard: short output = fast call = margin under the limit.
//   2. integrateFindings — TEXT-ONLY call that consolidates one batch of
//      chunk findings into a single compact block (added 2026-12-07 with
//      full-caderno coverage: a 100-page caderno yields 50 chunk findings,
//      far beyond the finalize call's 12-block ceiling; batches of 10 keep
//      every call small while the diagnosis still covers ALL pages).
//   3. finalizeDiagnosis — TEXT-ONLY call (no images) that integrates all
//      findings (or their batch consolidations) into the final 5-section
//      diagnosis and saves the turn; its prompt caps the diagnosis at
//      ~5.500 characters for the same reason.
// The client adds the resilience layer: automatic retries with backoff at
// every stage, adaptive splitting of a failing 2-page stage into single
// pages, a duplicate-turn check before retrying a save, and a partials
// cache so re-running an interrupted analysis resumes where it stopped.
// analyzeFault remains for the no-drawing case (single text-only call).
//
// READ-ONCE ARCHITECTURE (fix for "o app lê o mesmo desenho duas vezes",
// 2026-12-07): the extraction above used to run PER QUESTION — every new
// question or quick-action focus re-sent and re-read every page of the
// caderno (50 stages for 100 pages), and a session resumed from the
// history had to re-attach and re-read everything. Now the FIRST question
// that needs a document reads it ONCE in "inventory" mode (extractPages /
// integrateFindings with mode="inventory": a complete technical inventory
// of the pages, NOT filtered by one alarm — that is what makes the saved
// reading safe to reuse for any later question), the client saves the
// resulting findings blocks with saveDocumentReading, and every later
// question — any focus, and any later reopening of the session — goes
// straight to finalizeDiagnosis over the saved blocks (getDocumentReadings)
// without sending a single page image again.
//
// STAGE PERSISTENCE + PARALLEL READING (fix for "aparentemente está do
// mesmo jeito", 2026-12-07): the read-once fix above was correct in design
// but never completed in practice for the operator's 100-page caderno —
// 50 stages run strictly one after another, each a slow production
// inference call, took so long that he abandoned every attempt
// (document_readings stayed at 0 rows), and the completed stages lived
// only in browser memory, so each new attempt restarted at stage 1 and
// looked identical to the old behaviour. Two changes make the first
// reading actually finish and never restart: (1) the client runs up to 4
// page stages (and 3 consolidation batches) CONCURRENTLY — the stages are
// independent calls; (2) every completed stage is saved on the server the
// moment it finishes (saveReadingStage / document_reading_stages), and
// getDocumentReadings returns those stages so any later attempt — after a
// reload, in a resumed session, or with the same file re-attached — seeds
// its cache from them and resumes at the first unread stage.
// saveDocumentReading clears a document's stages once its reading is
// complete.
//
// BACKGROUND CONVERSION + READING (operator request, 2026-12-07 — "deixe
// tanto a conversão quanto a leitura [em segundo plano]"): everything
// above still had one hard limit — the work was DRIVEN by the browser.
// The browser rasterized the PDF and orchestrated every stage, so
// leaving the page stopped both the conversion and the reading (only the
// saved stages survived). Now the browser additionally uploads the file's
// BYTES (uploadDocumentFileChunk / completeDocumentFileUpload, stored in
// document_file_chunks) and a per-document JOB (document_reading_jobs)
// runs the whole pipeline on the server: processReadingJobs performs ONE
// stage per call — server-side conversion of the next 2 pages through the
// privileged pdftoppm/gm handlers (server/src/privileged.ts), the same
// inventory extraction prompt as extractPages, the stage save, and at the
// end the same batch consolidation + saveDocumentReading — driven in a
// loop by a background agent task (startDocumentReading →
// ctx.agent.spawnTask) and, while the page happens to be open, by the
// page itself as a booster. The operator can attach a caderno, leave,
// and come back to a finished reading. The browser-driven flow remains as
// the fallback for drawings whose bytes could not be uploaded.
//
// RETENTION (operator decision 2026-12-08 — "Restaura este e guarda os
// próximos"): the uploaded bytes are KEPT after the reading completes —
// the folha viewer renders diagnosis page links from them — and are
// deleted only when the session is deleted. Before 2026-12-08
// cleanupAfterReading deleted them the moment the reading was saved,
// which broke every folha link of finished readings (the viewer could
// only show "Folha não disponível").
//
// DURABLE PAGE IMAGES (fix for "o link não abre a folha", 2026-12-08):
// keeping the bytes was NOT enough — the viewer still had to RENDER the
// page on every open through ctx.executePrivileged(convertPdfPages),
// and once the converter's host cache file was gone (host restart /
// temp cleanup) each render re-sent the whole 8 MB PDF inside the
// privileged call, which failed with ECONNRESET on the direct action
// path (7 consecutive failures for document 14, pages 49 and 11 alike —
// the path was broken, not the page). Now every page the background
// pipeline converts is ALSO stored durably (document_page_images,
// 1350px JPEG) and getDocumentPageImage answers from that table with NO
// privileged call; the on-the-fly render remains only as a last resort
// for a page with no stored image. Documents read before this fix
// (bytes + saved reading, but no stored images) are filled by a
// dedicated BACKFILL: startPageImageBackfill spawns a background task
// that loops processPageImageJobs — a few pages per call, rendered
// through the daemon path, which is the path that can carry the
// whole-PDF call — with NO inference call anywhere: a backfill never
// re-reads a caderno and never touches sessions, turns or readings.
// The savePageImages action (added 2026-12-08, same day) is a third
// writer of the same table: it stores page images rendered OUTSIDE the
// server (pdftoppm -jpeg -scale-to 1350 — the converter's own
// parameters), so the durable store can still be filled when the
// privileged conversion channel itself is unavailable (ECONNRESET).
// It makes NO privileged call and NO inference call, never re-reads a
// caderno and never touches readings, turns or diagnoses.
// ---------------------------------------------------------------------------

type PageImageArg = {
  dataBase64: string;
  mimeType: string;
  caption: string;
};

async function assertSessionExists(ctx: Ctx, sessionId: number) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.id, sessionId))
    .limit(1);
  if (!rows[0]) throw new Error("Sessão não encontrada.");
}

async function buildContextBlock(
  ctx: Ctx,
  sessionId: number,
  question: string,
  focus: string | null,
): Promise<{
  contextBlock: string;
  priorTurnCount: number;
  maxDocPage: number | null;
}> {
  const db = ctx.db<typeof schema>();
  const [docRows, priorTurns] = await Promise.all([
    db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.sessionId, sessionId))
      .orderBy(asc(schema.documents.id)),
    db
      .select()
      .from(schema.turns)
      .where(eq(schema.turns.sessionId, sessionId))
      .orderBy(asc(schema.turns.id)),
  ]);

  const docList =
    docRows.length > 0
      ? docRows
          .map(
            (d, i) =>
              `${i + 1}. ${d.name} (${d.kind === "pdf" ? "PDF" : "foto"}, ${d.pageCount} página(s))`,
          )
          .join("\n")
      : "(nenhum desenho registrado nesta sessão)";

  const history =
    priorTurns.length > 0
      ? priorTurns
          .map(
            (t, i) =>
              `--- Consulta anterior ${i + 1} ---\nOperador: ${t.question}\nDiagnóstico anterior (resumo): ${t.markdown.slice(0, 1200)}`,
          )
          .join("\n\n")
      : "(esta é a primeira consulta desta sessão)";

  const focusText = focus
    ? (FOCUS_INSTRUCTIONS[focus] ?? "")
    : "FOCO DESTA CONSULTA: diagnóstico completo, preenchendo as 5 seções do formato obrigatório.";

  const contextBlock = `SESSÃO DE DIAGNÓSTICO — desenhos anexados, na sequência:
${docList}

HISTÓRICO DESTA SESSÃO (análises anteriores — mantenha a continuidade, o sinal pode ter saído de um painel para outro):
${history}

CONSULTA DO OPERADOR:
"${question}"

${focusText}`;

  return {
    contextBlock,
    priorTurnCount: priorTurns.length,
    maxDocPage:
      docRows.length > 0
        ? Math.max(...docRows.map((d) => d.pageCount))
        : null,
  };
}

async function runInference(
  ctx: Ctx,
  userPrompt: string,
  images: PageImageArg[],
  timeoutSecs: number,
): Promise<{ markdown: string }> {
  return await ctx.inference.complete(userPrompt, {
    schema: z.object({ markdown: z.string().min(1) }),
    system: SYSTEM_INSTRUCTION,
    images: images.map((img) => ({
      dataBase64: img.dataBase64,
      mimeType: img.mimeType as "image/jpeg" | "image/png",
      caption: img.caption,
    })),
    timeout_secs: timeoutSecs,
  });
}

// Diagnosis generation behind the QUALITY GATE (rodada 1, item 1):
// the generated text is validated BEFORE anything is saved — declared
// coverage vs the real total, the five sections, both certainty
// labels, page citations that resolve to existing folhas, no link to
// an external reference. On failure there is exactly ONE automatic
// repair (regenerate with the problems named); if it still fails,
// nothing is saved as complete and the operator reads, in clear
// Portuguese, what was missing.
async function generateDiagnosis(
  ctx: Ctx,
  prompt: string,
  opts: { expectedPages: number | null; maxPage: number | null },
): Promise<string> {
  const first = await runInference(ctx, prompt, [], 300);
  const firstCheck = validateDiagnosis(first.markdown, opts);
  if (firstCheck.ok) return first.markdown;
  const repairPrompt = `${prompt}

REPARAÇÃO OBRIGATÓRIA — a versão anterior deste diagnóstico NÃO passou na trava de qualidade pelos motivos abaixo. Reescreva o diagnóstico COMPLETO, corrigindo cada motivo, sem inventar dado que não esteja nas constatações:
${firstCheck.issues.map((i) => `- ${i}`).join("\n")}

Versão anterior (corrija-a; não a repita como está):
${first.markdown}`;
  const repaired = await runInference(ctx, repairPrompt, [], 300);
  const secondCheck = validateDiagnosis(repaired.markdown, opts);
  if (secondCheck.ok) return repaired.markdown;
  throw new Error(qualityGateFailureMessage(secondCheck.issues));
}

async function saveTurn(
  ctx: Ctx,
  sessionId: number,
  question: string,
  focus: string | null,
  markdown: string,
  isFirstTurn: boolean,
): Promise<{ turn_id: number; markdown: string; created_at: string }> {
  const db = ctx.db<typeof schema>();
  const inserted = await db
    .insert(schema.turns)
    .values({ sessionId, question, focus, markdown })
    .returning({ id: schema.turns.id, createdAt: schema.turns.createdAt });
  const turn = inserted[0];
  if (!turn) throw new Error("Não foi possível salvar o diagnóstico.");
  if (isFirstTurn) {
    await db
      .update(schema.sessions)
      .set({ title: question.slice(0, 120) })
      .where(eq(schema.sessions.id, sessionId));
  }
  ctx.invalidateQueries();
  return {
    turn_id: turn.id,
    markdown,
    created_at: turn.createdAt.toISOString(),
  };
}

// Duplicate-diagnosis rule, diagnosis quality gate, reading-failure
// wording and document-health classification live in ./quality.ts
// (pure, covered by tests/regression.test.ts).

// The fixed "question" of a document's one-time inventory reading — the
// extraction is deliberately NOT about a specific alarm, so the saved
// reading can serve every later question of the session. The browser uses
// the same text (client/src/App.tsx INVENTORY_QUESTION); keep them equal.
const INVENTORY_QUESTION =
  "Inventário técnico completo do caderno (leitura única do desenho, reutilizada em todas as consultas desta sessão)";

// Pages per reading stage: PAGES_PER_STAGE from ./quality.ts — must
// match the client's PAGES_PER_CALL so chunk indices mean the same
// thing in both drivers.
// Findings blocks per consolidation batch / finalize ceiling — must
// match the client's FINDINGS_PER_BATCH / MAX_FINAL_BLOCKS.
const FINDINGS_PER_BATCH = 10;
const MAX_FINAL_BLOCKS = 12;

// Stage prompts, shared verbatim by the browser-driven actions
// (extractPages / integrateFindings) and by the background worker
// (processReadingJobs) so both drivers produce identical findings.
function inventoryStagePrompt(
  contextBlock: string,
  chunkIndex: number,
  chunkCount: number,
  pageFrom: number,
  pageTo: number,
  totalPages: number,
): string {
  return `${contextBlock}

INVENTÁRIO TÉCNICO DE PÁGINAS — ETAPA ${chunkIndex + 1} DE ${chunkCount}:
As imagens anexadas a esta chamada são as páginas ${pageFrom} a ${pageTo} de ${totalPages} páginas/fotos do documento, cada uma identificada pela legenda (documento e página).

Extraia o INVENTÁRIO TÉCNICO COMPLETO destas páginas, de forma TELEGRÁFICA — no máximo 300 palavras, só tópicos curtos com os dados, sem frases completas e sem explicações. Esta leitura é feita UMA ÚNICA VEZ e será reutilizada para TODAS as consultas futuras sobre este caderno: NÃO filtre por um alarme específico — registre TUDO o que houver de técnico nestas páginas:
- identificação de cada folha (número e tipo: /EL, /RB, /ME, /RM) e do painel;
- circuitos, barramentos (ex.: 125 Vcc, 220 Vca) e componentes visíveis, com TAGs;
- réguas de bornes e números de borne; contatos NA/NF com a numeração dos terminais (ex.: 13-14, 21-22) e bobinas (A1-A2);
- fusíveis, minidisjuntores, relés e chaves presentes, com suas características legíveis;
- referências cruzadas (Folha/LinhaColuna) e destinos de sinal para outros desenhos/painéis;
- alarmes, sinalizações e textos de plaquetas legíveis.
Cite a página e a coordenada (Linha A-F, Coluna 1-8) de cada item. NÃO produza diagnóstico, NÃO monte procedimento de correção e NÃO peça novos desenhos nesta etapa: apenas registre o inventário destas páginas, pois ele será integrado ao das demais páginas e reutilizado nas consultas.`;
}

function questionStagePrompt(
  contextBlock: string,
  chunkIndex: number,
  chunkCount: number,
  pageFrom: number,
  pageTo: number,
  totalPages: number,
): string {
  return `${contextBlock}

EXTRAÇÃO DE PÁGINAS — ETAPA ${chunkIndex + 1} DE ${chunkCount}:
As imagens anexadas a esta chamada são as páginas ${pageFrom} a ${pageTo} de ${totalPages} páginas/fotos anexadas no total, cada uma identificada pela legenda (documento e página).

Extraia SOMENTE destas páginas, de forma TELEGRÁFICA — no máximo 250 palavras, só tópicos curtos com os dados, sem frases completas e sem explicações — tudo o que for relevante para a consulta do operador:
- identificação de cada folha (número e tipo: /EL, /RB, /ME, /RM) e do painel;
- circuitos, barramentos (ex.: 125 Vcc, 220 Vca) e componentes visíveis, com TAGs;
- réguas de bornes e números de borne; contatos NA/NF com a numeração dos terminais (ex.: 13-14, 21-22) e bobinas (A1-A2);
- fusíveis, minidisjuntores, relés e chaves presentes, com suas características legíveis;
- referências cruzadas (Folha/LinhaColuna) e destinos de sinal para outros desenhos/painéis;
- qualquer relação direta com a falha ou alarme consultado.
Cite a página e a coordenada (Linha A-F, Coluna 1-8) de cada constatação. NÃO produza o diagnóstico final, NÃO monte o procedimento de correção e NÃO peça novos desenhos nesta etapa: apenas registre as constatações destas páginas, pois elas serão integradas às das demais páginas na etapa final.`;
}

function consolidatePrompt(
  contextBlock: string,
  mode: "question" | "inventory",
  batchIndex: number,
  batchCount: number,
  partials: string[],
): string {
  const findings = partials
    .map((p, i) => `--- Constatações ${i + 1} do lote ---\n${p}`)
    .join("\n\n");
  const inventory = mode === "inventory";
  return `${contextBlock}

${inventory ? "CONSOLIDAÇÃO DE INVENTÁRIO" : "CONSOLIDAÇÃO DE CONSTATAÇÕES"} — LOTE ${batchIndex + 1} DE ${batchCount}:
Abaixo estão os ${inventory ? "inventários telegráficos" : "as constatações telegráficas"} extraídos de um grupo de páginas do caderno anexado. Consolide-os em UM ÚNICO bloco ${inventory ? "de inventário" : "de constatações"}, de forma TELEGRÁFICA — no máximo cerca de 600 palavras — preservando TODOS os dados técnicos, sem exceção:
- identificação de cada folha (número e tipo: /EL, /RB, /ME, /RM) e do painel, com a página de cada item;
- circuitos, barramentos e componentes com suas TAGs;
- réguas de bornes e números de borne; contatos NA/NF com a numeração dos terminais; bobinas (A1-A2);
- fusíveis, minidisjuntores, relés e chaves com suas características;
- referências cruzadas (Folha/LinhaColuna) e destinos de sinal para outros desenhos/painéis;
- ${inventory ? "qualquer outro dado técnico legível das páginas (valores, ajustes, alarmes, textos de plaquetas)" : "qualquer relação direta com a falha ou alarme consultado"}.
Elimine apenas repetições entre ${inventory ? "os inventários" : "as constatações"}. Se ${inventory ? "um inventário" : "uma constatação"} registrar que algo não aparece nas páginas ${inventory ? "dele" : "dela"}, preserve essa informação com o intervalo de páginas correspondente. NÃO produza diagnóstico, NÃO monte procedimento de correção e NÃO peça novos desenhos: apenas consolide ${inventory ? "o inventário" : "as constatações"} deste lote, pois ${inventory ? "ele será salvo como a leitura definitiva deste documento e integrado aos dos demais documentos nas consultas" : "elas serão integradas às dos demais lotes na etapa final"}.

${inventory ? "INVENTÁRIOS" : "CONSTATAÇÕES"} DO LOTE:
${findings}`;
}

// ---------------------------------------------------------------------------
// Background pipeline helpers (see the BACKGROUND note above).
// ---------------------------------------------------------------------------

function getDb(ctx: Ctx) {
  return ctx.db<typeof schema>();
}
type Db = ReturnType<typeof getDb>;

async function assertDocumentInSession(
  ctx: Ctx,
  sessionId: number,
  documentId: number,
): Promise<typeof schema.documents.$inferSelect> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.id, documentId),
        eq(schema.documents.sessionId, sessionId),
      ),
    )
    .limit(1);
  const doc = rows[0];
  if (!doc) throw new Error("Desenho não encontrado nesta sessão.");
  return doc;
}

// Reassembles a document's uploaded file bytes (base64) from its stored
// chunks. Slices were cut on 3-byte boundaries, so plain concatenation in
// chunk order reproduces the file's base64 exactly.
async function assembleFileBase64(
  db: Db,
  documentId: number,
): Promise<string | null> {
  const rows = await db
    .select()
    .from(schema.documentFileChunks)
    .where(eq(schema.documentFileChunks.documentId, documentId))
    .orderBy(asc(schema.documentFileChunks.chunkIndex));
  if (rows.length === 0) return null;
  return rows.map((r) => r.data).join("");
}


// ---------------------------------------------------------------------------
// Document health + content identity (rodada 1, item 3).
//
// contentHash is the SHA-256 of the file bytes. It is computed and
// STORED when an upload completes; for documents uploaded before
// migration 0008 it is computed from the stored bytes only when needed
// to confirm a suspected duplicate (same name + page count in the
// session, or a new upload to compare against) and cached in memory —
// read-only, so merely listing/opening a session never rewrites an old
// document's row.
// ---------------------------------------------------------------------------

const legacyHashCache = new Map<number, string>();

async function sha256HexOfBase64(base64: string): Promise<string> {
  const bytes = Buffer.from(base64, "base64");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function computeContentHash(
  db: Db,
  documentId: number,
): Promise<string | null> {
  const cached = legacyHashCache.get(documentId);
  if (cached) return cached;
  const assembled = await assembleFileBase64(db, documentId);
  if (!assembled) return null;
  const hash = await sha256HexOfBase64(assembled);
  legacyHashCache.set(documentId, hash);
  return hash;
}

type DocRow = typeof schema.documents.$inferSelect;

// Builds the health inputs of a set of documents (one session's, or all
// sessions' for the history badges) from the stored state. Hashes are
// filled from the stored column; `confirmDuplicates` additionally
// computes the hash of legacy documents that look like duplicates of
// another document in the SAME session (same name, kind and page
// count) — content, never name alone, decides duplication.
async function documentHealthInputs(
  db: Db,
  docs: DocRow[],
  confirmDuplicates: boolean,
): Promise<DocumentHealthInput[]> {
  if (docs.length === 0) return [];
  const docIds = docs.map((d) => d.id);
  const [readingRows, fileRows, jobRows, stageRows, imageRows, imageJobRows] =
    await Promise.all([
      db
        .select({ documentId: schema.documentReadings.documentId })
        .from(schema.documentReadings)
        .where(inArray(schema.documentReadings.documentId, docIds)),
      db
        .select({
          documentId: schema.documentFiles.documentId,
          complete: schema.documentFiles.complete,
        })
        .from(schema.documentFiles)
        .where(inArray(schema.documentFiles.documentId, docIds)),
      db
        .select()
        .from(schema.documentReadingJobs)
        .where(inArray(schema.documentReadingJobs.documentId, docIds))
        .orderBy(asc(schema.documentReadingJobs.id)),
      db
        .select({
          documentId: schema.documentReadingStages.documentId,
          chunkIndex: schema.documentReadingStages.chunkIndex,
        })
        .from(schema.documentReadingStages)
        .where(
          and(
            inArray(schema.documentReadingStages.documentId, docIds),
            eq(schema.documentReadingStages.kind, "chunk"),
          ),
        ),
      db
        .select({ documentId: schema.documentPageImages.documentId })
        .from(schema.documentPageImages)
        .where(inArray(schema.documentPageImages.documentId, docIds)),
      db
        .select()
        .from(schema.documentPageImageJobs)
        .where(inArray(schema.documentPageImageJobs.documentId, docIds))
        .orderBy(asc(schema.documentPageImageJobs.id)),
    ]);
  const readingDocs = new Set(readingRows.map((r) => r.documentId));
  const fileDocs = new Set(
    fileRows.filter((f) => f.complete === 1).map((f) => f.documentId),
  );
  const latestJob = new Map<
    number,
    typeof schema.documentReadingJobs.$inferSelect
  >();
  for (const j of jobRows) latestJob.set(j.documentId, j);
  const latestImageJob = new Map<
    number,
    typeof schema.documentPageImageJobs.$inferSelect
  >();
  for (const j of imageJobRows) latestImageJob.set(j.documentId, j);
  const stageChunks = new Map<number, Set<number>>();
  for (const s of stageRows) {
    let set = stageChunks.get(s.documentId);
    if (!set) {
      set = new Set();
      stageChunks.set(s.documentId, set);
    }
    set.add(s.chunkIndex);
  }
  const imageCounts = new Map<number, number>();
  for (const r of imageRows) {
    imageCounts.set(r.documentId, (imageCounts.get(r.documentId) ?? 0) + 1);
  }

  const hashes = new Map<number, string | null>(
    docs.map((d) => [d.id, d.contentHash]),
  );
  if (confirmDuplicates) {
    const byShape = new Map<string, DocRow[]>();
    for (const d of docs) {
      const key = `${d.sessionId}|${d.kind}|${d.pageCount}|${d.name}`;
      const group = byShape.get(key) ?? [];
      group.push(d);
      byShape.set(key, group);
    }
    for (const group of byShape.values()) {
      if (group.length < 2) continue;
      for (const d of group) {
        if (hashes.get(d.id) || !fileDocs.has(d.id)) continue;
        hashes.set(d.id, await computeContentHash(db, d.id));
      }
    }
  }

  return docs.map((d) => {
    const hasReading = readingDocs.has(d.id);
    return {
      documentId: d.id,
      name: d.name,
      kind: d.kind,
      pageCount: d.pageCount,
      contentHash: hashes.get(d.id) ?? null,
      hasFile: fileDocs.has(d.id),
      hasReading,
      pagesRead: hasReading
        ? d.pageCount
        : pagesCoveredByChunks(stageChunks.get(d.id) ?? [], d.pageCount),
      imagesSaved: imageCounts.get(d.id) ?? 0,
      jobStatus: latestJob.get(d.id)?.status ?? null,
      imagesJobStatus: latestImageJob.get(d.id)?.status ?? null,
    };
  });
}

async function sessionDocumentHealth(
  db: Db,
  sessionId: number,
): Promise<{
  docs: DocRow[];
  inputs: DocumentHealthInput[];
  health: Map<number, DocumentHealth>;
}> {
  const docs = await db
    .select()
    .from(schema.documents)
    .where(eq(schema.documents.sessionId, sessionId))
    .orderBy(asc(schema.documents.id));
  const inputs = await documentHealthInputs(db, docs, true);
  return { docs, inputs, health: classifyDocuments(inputs) };
}

function healthFields(health: DocumentHealth | undefined) {
  return {
    health_kind: health?.kind ?? "pending",
    health_badge: health?.badge ?? "sem leitura salva",
    health_detail: health?.detail ?? "",
    duplicate_of: health?.duplicateOf ?? null,
    non_blocking: health?.nonBlocking ?? false,
    removable: health?.removable ?? false,
  };
}

// Copies a complete document's saved reading + page images onto an
// identical-content document (same hash), so the new copy is usable
// immediately with NO re-reading and NO re-rendering. The keeper is
// only read, never modified.
async function reuseCompleteDocument(
  db: Db,
  sessionId: number,
  targetDocumentId: number,
  keeperDocumentId: number,
): Promise<void> {
  const [blocks, images] = await Promise.all([
    db
      .select()
      .from(schema.documentReadings)
      .where(eq(schema.documentReadings.documentId, keeperDocumentId))
      .orderBy(asc(schema.documentReadings.blockIndex)),
    db
      .select()
      .from(schema.documentPageImages)
      .where(eq(schema.documentPageImages.documentId, keeperDocumentId))
      .orderBy(asc(schema.documentPageImages.page)),
  ]);
  await db
    .delete(schema.documentReadings)
    .where(eq(schema.documentReadings.documentId, targetDocumentId));
  if (blocks.length > 0) {
    await db.insert(schema.documentReadings).values(
      blocks.map((b) => ({
        sessionId,
        documentId: targetDocumentId,
        blockIndex: b.blockIndex,
        findings: b.findings,
        totalPages: b.totalPages,
      })),
    );
  }
  await db
    .delete(schema.documentPageImages)
    .where(eq(schema.documentPageImages.documentId, targetDocumentId));
  for (const img of images) {
    await db.insert(schema.documentPageImages).values({
      sessionId,
      documentId: targetDocumentId,
      page: img.page,
      dataBase64: img.dataBase64,
    });
  }
  await cleanupAfterReading(db, targetDocumentId);
}

// Releases everything a finished reading no longer needs: its in-progress
// stages and its background job (marked done). The uploaded file bytes are
// KEPT — retention policy, operator decision 2026-12-08 ("Restaura este e
// guarda os próximos"): the folha viewer renders diagnosis page links from
// them, so deleting them would break every link of a finished reading.
// They are deleted only with the session (deleteSession).
async function cleanupAfterReading(db: Db, documentId: number): Promise<void> {
  await db
    .delete(schema.documentReadingStages)
    .where(eq(schema.documentReadingStages.documentId, documentId));
  await db
    .update(schema.documentReadingJobs)
    .set({
      status: "done",
      error: null,
      claimToken: null,
      claimedAt: null,
      heartbeatAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.documentReadingJobs.documentId, documentId),
        inArray(schema.documentReadingJobs.status, ["queued", "running"]),
      ),
    );
}

// Persists a document's finished reading blocks — the same writes
// saveDocumentReading performs — followed by cleanupAfterReading.
// A finished reading must also leave the folha viewer able to open
// every page: when page images are still missing (the reading ran in
// the browser, or server conversion was failing while it read), the
// page-image backfill is started right here, best-effort — the
// operator should never discover the gap by tapping a folha link.
async function persistDocumentReading(
  ctx: Ctx,
  db: Db,
  sessionId: number,
  documentId: number,
  totalPages: number,
  blocks: string[],
): Promise<void> {
  await db
    .delete(schema.documentReadings)
    .where(eq(schema.documentReadings.documentId, documentId));
  await db.insert(schema.documentReadings).values(
    blocks.map((b, i) => ({
      sessionId,
      documentId,
      blockIndex: i,
      findings: b,
      totalPages,
    })),
  );
  await cleanupAfterReading(db, documentId);
  try {
    const docRows = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.id, documentId))
      .limit(1);
    const doc = docRows[0];
    if (doc) await ensurePageImageBackfill(ctx, doc);
  } catch {
    // Best-effort: getDocumentPageImage and the session panel retry
    // the backfill start when the operator actually opens a folha.
  }
}

const workerResult = z.object({
  processed: z.boolean(),
  busy: z.boolean(),
  active_jobs: z.number(),
  document_id: z.number().nullable(),
  stage: z.enum(["chunk", "batch", "complete", "none"]),
  pages_read: z.number(),
  total_pages: z.number(),
  reading_complete: z.boolean(),
  job_status: z.string().nullable(),
  error: z.string().nullable(),
});
type WorkerResult = z.infer<typeof workerResult>;

// Response of getDocumentPageImage (the folha viewer behind the
// diagnosis page/folha links): one rendered page image, or an honest
// available=false when no source holds that page anymore.
// preparing=true means the page is not stored YET but the server holds
// the file and the saved reading and the page-image backfill is (now)
// filling the store — the viewer waits and retries instead of showing
// a dead-end communication error.
const pageImageResponse = z.object({
  available: z.boolean(),
  preparing: z.boolean(),
  data_base64: z.string().nullable(),
  document_name: z.string(),
  page_count: z.number(),
});

// Response of processPageImageJobs (one step of the page-image backfill).
const pageImageWorkerResult = z.object({
  processed: z.boolean(),
  busy: z.boolean(),
  active_jobs: z.number(),
  document_id: z.number().nullable(),
  stage: z.enum(["pages", "complete", "none"]),
  pages_saved: z.number(),
  total_pages: z.number(),
  complete: z.boolean(),
  job_status: z.string().nullable(),
  error: z.string().nullable(),
});
type PageImageWorkerResult = z.infer<typeof pageImageWorkerResult>;

const CLAIM_TTL_MS = 180_000;
const MAX_STAGE_ATTEMPTS = 5;
// Transient infrastructure failures (connection resets, timeouts, the
// inference channel dropping a call) are NOT stage failures: production
// inference is slow and flaky, and a 100-page caderno needs ~55 calls,
// so a few resets along the way are expected. They get a much larger
// budget, a growing wait between attempts, and the job only fails when
// the budget is exhausted — with the pages already read kept saved, so a
// manual retry resumes exactly where the reading stopped.
const MAX_TRANSIENT_ATTEMPTS = 30;

// Wait before the next attempt of a stage that hit a transient failure:
// 20 s, 45 s, 90 s, then 150 s (always below the claim TTL, which is
// what enforces the wait — see failStage).
function transientBackoffMs(attempts: number): number {
  if (attempts <= 1) return 20_000;
  if (attempts === 2) return 45_000;
  if (attempts === 3) return 90_000;
  return 150_000;
}

function idleWorkerResult(activeJobs: number, busy: boolean): WorkerResult {
  return {
    processed: false,
    busy,
    active_jobs: activeJobs,
    document_id: null,
    stage: "none",
    pages_read: 0,
    total_pages: 0,
    reading_complete: false,
    job_status: null,
    error: null,
  };
}

async function countActiveJobs(db: Db): Promise<number> {
  const rows = await db
    .select({ id: schema.documentReadingJobs.id })
    .from(schema.documentReadingJobs)
    .where(
      inArray(schema.documentReadingJobs.status, ["queued", "running"]),
    );
  return rows.length;
}

// Sends a document's stored bytes to the converter's host-side cache
// in SMALL slices (appendFileChunk). The whole file in one privileged
// call — an 8 MB caderno is ~11 MB of base64 — kept dying with
// ECONNRESET (2026-12-08, and again 2026-12-21: the 130-page UNIFILAR
// GERADORES was read and diagnosed, but every folha link failed with
// "falha de comunicação" because no page image could be rendered).
// Slices are cut on 3-byte boundaries of the base64 (multiples of 4
// chars), so each slice decodes independently and appending the
// decoded bytes in order reproduces the file exactly.
const CONVERTER_CHUNK_CHARS = 512_000;

async function uploadBytesToConverter(
  ctx: Ctx,
  db: Db,
  doc: typeof schema.documents.$inferSelect,
  fileKey: string,
): Promise<void> {
  const assembled = await assembleFileBase64(db, doc.id);
  if (!assembled) {
    throw new Error(
      doc.kind === "image"
        ? "Os dados da foto não foram encontrados no servidor."
        : "Os dados do PDF não foram encontrados no servidor.",
    );
  }
  const totalChunks = Math.max(
    1,
    Math.ceil(assembled.length / CONVERTER_CHUNK_CHARS),
  );
  const uploadId = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
  for (let i = 0; i < totalChunks; i++) {
    await ctx.executePrivileged(privileged.appendFileChunk, {
      file_key: fileKey,
      upload_id: uploadId,
      chunk_index: i,
      total_chunks: totalChunks,
      data_base64: assembled.slice(
        i * CONVERTER_CHUNK_CHARS,
        (i + 1) * CONVERTER_CHUNK_CHARS,
      ),
    });
  }
}

// Converts the pages of one stage on the server (privileged handlers):
// pdftoppm for PDFs and GraphicsMagick downscaling for a field photo.
// The converter caches the file host-side; when the cache is gone the
// stored bytes are re-sent IN SLICES (uploadBytesToConverter) — never
// as one whole-file payload, which resets the transport.
async function convertStagePages(
  ctx: Ctx,
  db: Db,
  doc: typeof schema.documents.$inferSelect,
  from: number,
  to: number,
): Promise<PageImageArg[]> {
  const fileKey = `doc-${doc.id}`;
  if (doc.kind === "image") {
    const convert = () =>
      ctx.executePrivileged(privileged.convertImageFile, {
        file_key: fileKey,
      });
    let converted: Awaited<ReturnType<typeof convert>>;
    try {
      converted = await convert();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!/não encontrad/i.test(message)) throw e;
      await uploadBytesToConverter(ctx, db, doc, fileKey);
      converted = await convert();
    }
    return [
      {
        dataBase64: converted.data_base64,
        mimeType: "image/jpeg",
        caption: `${doc.name} — foto de campo`,
      },
    ];
  }
  const pageNumbers: number[] = [];
  for (let p = from; p <= to; p++) pageNumbers.push(p);
  const toArgs = (
    pages: { page: number; data_base64: string }[],
  ): PageImageArg[] =>
    pages.map((p) => ({
      dataBase64: p.data_base64,
      mimeType: "image/jpeg",
      caption: `${doc.name} — página ${p.page} de ${doc.pageCount}`,
    }));
  const convert = () =>
    ctx.executePrivileged(privileged.convertPdfPages, {
      file_key: fileKey,
      pages: pageNumbers,
    });
  try {
    return toArgs((await convert()).pages);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!/não encontrado/i.test(message)) throw e;
    await uploadBytesToConverter(ctx, db, doc, fileKey);
    return toArgs((await convert()).pages);
  }
}

// ---------------------------------------------------------------------------
// Durable page images (document_page_images) — see the DURABLE PAGE
// IMAGES note at the top of this file. The stored image is what the
// folha viewer serves; it is written once, when a page is converted on
// the server (background reading stage or page-image backfill), and
// read by getDocumentPageImage with no privileged call at all.
// ---------------------------------------------------------------------------

// Stores the rendered images of pages `from..to` (in order) of a
// document, replacing any image previously stored for those pages. For
// a field photo the single converted image is page 1.
async function saveStoredPageImages(
  db: Db,
  sessionId: number,
  doc: typeof schema.documents.$inferSelect,
  from: number,
  images: PageImageArg[],
): Promise<void> {
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img) continue;
    const page = doc.kind === "image" ? 1 : from + i;
    if (page < 1 || page > doc.pageCount) continue;
    await db
      .delete(schema.documentPageImages)
      .where(
        and(
          eq(schema.documentPageImages.documentId, doc.id),
          eq(schema.documentPageImages.page, page),
        ),
      );
    await db.insert(schema.documentPageImages).values({
      sessionId,
      documentId: doc.id,
      page,
      dataBase64: img.dataBase64,
    });
  }
}

// The stored rendered image of one page, or null when this document has
// none for that page (never rendered on the server, or rendered before
// the durable page-image store existed and not backfilled yet).
async function getStoredPageImage(
  db: Db,
  documentId: number,
  page: number,
): Promise<string | null> {
  const rows = await db
    .select({ dataBase64: schema.documentPageImages.dataBase64 })
    .from(schema.documentPageImages)
    .where(
      and(
        eq(schema.documentPageImages.documentId, documentId),
        eq(schema.documentPageImages.page, page),
      ),
    )
    .limit(1);
  return rows[0]?.dataBase64 ?? null;
}

// How many of a document's pages already have a stored image.
async function countStoredPageImages(
  db: Db,
  documentId: number,
): Promise<number> {
  const rows = await db
    .select({ id: schema.documentPageImages.id })
    .from(schema.documentPageImages)
    .where(eq(schema.documentPageImages.documentId, documentId));
  return rows.length;
}

async function countActivePageImageJobs(db: Db): Promise<number> {
  const rows = await db
    .select({ id: schema.documentPageImageJobs.id })
    .from(schema.documentPageImageJobs)
    .where(
      inArray(schema.documentPageImageJobs.status, ["queued", "running"]),
    );
  return rows.length;
}

function idlePageImageResult(
  activeJobs: number,
  busy: boolean,
): PageImageWorkerResult {
  return {
    processed: false,
    busy,
    active_jobs: activeJobs,
    document_id: null,
    stage: "none",
    pages_saved: 0,
    total_pages: 0,
    complete: false,
    job_status: null,
    error: null,
  };
}

// Ensures a page-image BACKFILL job exists (and its background driver
// is spawned) for a document that has its file bytes and its saved
// reading on the server but is still missing stored page images.
// Idempotent: complete images, or a live backfill job with a recent
// heartbeat, are left alone (unless restart). This is the ONE place
// that creates backfill jobs — startPageImageBackfill, the reading
// completion path (persistDocumentReading) and getDocumentPageImage
// all funnel through it, so a caderno whose reading finished without
// stored images (browser-driven reading, or a conversion channel that
// was down while it read) starts filling its folha images on its own
// instead of waiting for the operator to reopen the session.
async function ensurePageImageBackfill(
  ctx: Ctx,
  doc: typeof schema.documents.$inferSelect,
  restart = false,
): Promise<{ queued: boolean; spawned: boolean }> {
  const db = ctx.db<typeof schema>();
  const [fileRows, readingRows] = await Promise.all([
    db
      .select({ id: schema.documentFiles.id })
      .from(schema.documentFiles)
      .where(
        and(
          eq(schema.documentFiles.documentId, doc.id),
          eq(schema.documentFiles.complete, 1),
        ),
      )
      .limit(1),
    db
      .select({ id: schema.documentReadings.id })
      .from(schema.documentReadings)
      .where(eq(schema.documentReadings.documentId, doc.id))
      .limit(1),
  ]);
  if (!fileRows[0] || !readingRows[0]) {
    return { queued: false, spawned: false };
  }
  const saved = await countStoredPageImages(db, doc.id);
  if (saved >= doc.pageCount) return { queued: false, spawned: false };
  const jobRows = await db
    .select()
    .from(schema.documentPageImageJobs)
    .where(eq(schema.documentPageImageJobs.documentId, doc.id))
    .orderBy(desc(schema.documentPageImageJobs.id))
    .limit(1);
  const existing = jobRows[0];
  const STALE_MS = 10 * 60 * 1000;
  if (
    existing &&
    (existing.status === "queued" || existing.status === "running") &&
    !restart
  ) {
    const lastBeat = existing.heartbeatAt ?? existing.createdAt;
    if (Date.now() - lastBeat.getTime() < STALE_MS) {
      return { queued: false, spawned: false };
    }
  }
  if (existing) {
    await db
      .update(schema.documentPageImageJobs)
      .set({
        status: "queued",
        error: null,
        attempts: 0,
        claimToken: null,
        claimedAt: null,
        heartbeatAt: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.documentPageImageJobs.id, existing.id));
  } else {
    const inserted = await db
      .insert(schema.documentPageImageJobs)
      .values({
        sessionId: doc.sessionId,
        documentId: doc.id,
        status: "queued",
      })
      .returning({ id: schema.documentPageImageJobs.id });
    if (!inserted[0]) return { queued: false, spawned: false };
  }
  const dedupeKey =
    restart || existing?.status === "failed"
      ? `hydrodiag-page-images-doc-${doc.id}-${Date.now()}`
      : `hydrodiag-page-images-doc-${doc.id}`;
  const spawned = await ctx.agent.spawnTask(
    `Tarefa em segundo plano do HydroDiag AI: preencher as IMAGENS DAS PÁGINAS do desenho "${doc.name}" (document_id ${doc.id}, ${doc.pageCount} página(s)) da sessão ${doc.sessionId}. O arquivo e a leitura única desse caderno já estão salvos no servidor; esta tarefa NÃO lê o caderno de novo — nenhuma chamada de inferência é necessária nem permitida. Ela apenas renderiza as páginas que ainda não têm imagem guardada e as salva no servidor, para os links de folha dos diagnósticos abrirem sempre.

Procedimento: chame a ação processPageImageJobs deste artefato repetidamente, sem argumentos. Cada chamada executa UMA etapa no servidor (renderiza poucas páginas e guarda as imagens) e devolve o estado: processed, busy, document_id, pages_saved, total_pages, complete, job_status, error. Aguarde alguns segundos entre uma chamada e outra. Continue chamando enquanto o document_id ${doc.id} não estiver concluído — inclusive se uma chamada devolver busy=true (outro executor está numa etapa) ou se as etapas forem de outro documento (a fila é compartilhada).

Pare somente quando: (a) uma resposta indicar complete=true para o document_id ${doc.id}; ou (b) job_status="failed" para esse documento; ou (c) active_jobs=0 com processed=false por duas chamadas seguidas. Ao parar, relate em UMA frase o resultado final (imagens completas com o total de páginas, ou o motivo da falha registrado em error). Não faça perguntas e não altere nenhum outro dado — em especial, não toque em sessões, diagnósticos, turnos ou leituras salvas.`,
    { expectsAction: "processPageImageJobs", dedupeKey },
  );
  return { queued: true, spawned: spawned.ok };
}

// Pages of a document already covered by saved reading stages (or the
// full count when the reading is saved) — the real state the failure
// message must reflect: with zero pages read it must NOT claim that
// "as páginas já lidas estão salvas" (document 18, 0/100).
async function pagesReadSoFar(db: Db, documentId: number): Promise<number> {
  const docRows = await db
    .select({ pageCount: schema.documents.pageCount })
    .from(schema.documents)
    .where(eq(schema.documents.id, documentId))
    .limit(1);
  const total = docRows[0]?.pageCount ?? 0;
  const reading = await db
    .select({ id: schema.documentReadings.id })
    .from(schema.documentReadings)
    .where(eq(schema.documentReadings.documentId, documentId))
    .limit(1);
  if (reading[0]) return total;
  const stages = await db
    .select({ chunkIndex: schema.documentReadingStages.chunkIndex })
    .from(schema.documentReadingStages)
    .where(
      and(
        eq(schema.documentReadingStages.documentId, documentId),
        eq(schema.documentReadingStages.kind, "chunk"),
      ),
    );
  return pagesCoveredByChunks(
    stages.map((r) => r.chunkIndex),
    total,
  );
}

// ONE step of the page-image BACKFILL (see processPageImageJobs): claims
// the oldest unclaimed backfill job, renders the next group of pages
// that still have no stored image (the same privileged converters the
// reading pipeline uses) and stores them. NO inference call is made —
// the document's reading already exists and is never touched here.
// Error accounting mirrors the reading worker: transient failures get
// the large budget + backoff, real errors fail the job at 5.
async function runOnePageImageStage(ctx: Ctx): Promise<PageImageWorkerResult> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const jobs = await db
    .select()
    .from(schema.documentPageImageJobs)
    .where(
      inArray(schema.documentPageImageJobs.status, ["queued", "running"]),
    )
    .orderBy(asc(schema.documentPageImageJobs.id));
  let job: typeof schema.documentPageImageJobs.$inferSelect | null = null;
  for (const candidate of jobs) {
    if (
      !candidate.claimedAt ||
      now - candidate.claimedAt.getTime() > CLAIM_TTL_MS
    ) {
      job = candidate;
      break;
    }
  }
  if (!job) return idlePageImageResult(jobs.length, jobs.length > 0);
  const claimed = job;
  const token = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  await db
    .update(schema.documentPageImageJobs)
    .set({
      status: "running",
      claimToken: token,
      claimedAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(eq(schema.documentPageImageJobs.id, claimed.id));

  const finishWithError = async (
    rawMessage: string,
  ): Promise<PageImageWorkerResult> => {
    const transient = isTransientError(rawMessage);
    const previousTransient = claimed.error
      ? isTransientError(claimed.error)
      : null;
    const attempts =
      previousTransient === transient ? claimed.attempts + 1 : 1;
    const failed = transient
      ? attempts >= MAX_TRANSIENT_ATTEMPTS
      : attempts >= MAX_STAGE_ATTEMPTS;
    const message = operatorErrorMessage(
      rawMessage,
      transient && failed,
      await pagesReadSoFar(db, claimed.documentId),
    );
    if (transient && !failed) {
      const backoff = transientBackoffMs(attempts);
      const nowMs = Date.now();
      await db
        .update(schema.documentPageImageJobs)
        .set({
          status: "running",
          error: message,
          attempts,
          claimedAt: new Date(nowMs - (CLAIM_TTL_MS - backoff)),
          heartbeatAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        })
        .where(eq(schema.documentPageImageJobs.id, claimed.id));
    } else {
      await db
        .update(schema.documentPageImageJobs)
        .set({
          status: failed ? "failed" : "running",
          error: message,
          attempts,
          claimToken: null,
          claimedAt: null,
          heartbeatAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.documentPageImageJobs.id, claimed.id));
    }
    return {
      processed: false,
      busy: false,
      active_jobs: await countActivePageImageJobs(db),
      document_id: claimed.documentId,
      stage: "none",
      pages_saved: 0,
      total_pages: 0,
      complete: false,
      job_status: failed ? "failed" : "running",
      error: message,
    };
  };

  try {
    const docRows = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.id, claimed.documentId))
      .limit(1);
    const doc = docRows[0];
    if (!doc) {
      return await finishWithError(
        "O desenho deste trabalho de imagens não existe mais.",
      );
    }

    const storedRows = await db
      .select({ page: schema.documentPageImages.page })
      .from(schema.documentPageImages)
      .where(eq(schema.documentPageImages.documentId, doc.id));
    const storedPages = new Set(storedRows.map((r) => r.page));
    let firstMissing = -1;
    for (let p = 1; p <= doc.pageCount; p++) {
      if (!storedPages.has(p)) {
        firstMissing = p;
        break;
      }
    }

    const markDone = async (
      pagesSaved: number,
    ): Promise<PageImageWorkerResult> => {
      await db
        .update(schema.documentPageImageJobs)
        .set({
          status: "done",
          error: null,
          attempts: 0,
          claimToken: null,
          claimedAt: null,
          heartbeatAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.documentPageImageJobs.id, claimed.id));
      ctx.invalidateQueries();
      return {
        processed: true,
        busy: false,
        active_jobs: await countActivePageImageJobs(db),
        document_id: doc.id,
        stage: "complete",
        pages_saved: pagesSaved,
        total_pages: doc.pageCount,
        complete: true,
        job_status: "done",
        error: null,
      };
    };

    if (firstMissing < 0) {
      // Every page already has a stored image: nothing to render.
      return await markDone(doc.pageCount);
    }

    const from = firstMissing;
    const to =
      doc.kind === "image"
        ? from
        : Math.min(from + PAGES_PER_STAGE - 1, doc.pageCount);
    const images = await convertStagePages(ctx, db, doc, from, to);
    await saveStoredPageImages(db, claimed.sessionId, doc, from, images);
    const savedNow = await countStoredPageImages(db, doc.id);
    if (savedNow >= doc.pageCount) {
      return await markDone(savedNow);
    }
    await db
      .update(schema.documentPageImageJobs)
      .set({
        error: null,
        attempts: 0,
        claimToken: null,
        claimedAt: null,
        heartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.documentPageImageJobs.id, claimed.id));
    return {
      processed: true,
      busy: false,
      active_jobs: await countActivePageImageJobs(db),
      document_id: doc.id,
      stage: "pages",
      pages_saved: savedNow,
      total_pages: doc.pageCount,
      complete: false,
      job_status: "running",
      error: null,
    };
  } catch (e) {
    return await finishWithError(
      e instanceof Error ? e.message : String(e),
    );
  }
}

// ONE stage of the background pipeline (see processReadingJobs): claims
// the oldest unclaimed job, then performs exactly one small step — one
// page-group conversion+extraction, one consolidation batch, or the
// final save — and releases the claim. Every inference call stays as
// small as the browser pipeline's; the DRIVER (background task / open
// page) supplies the repetition the browser used to supply.
async function runOneBackgroundStage(ctx: Ctx): Promise<WorkerResult> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const jobs = await db
    .select()
    .from(schema.documentReadingJobs)
    .where(inArray(schema.documentReadingJobs.status, ["queued", "running"]))
    .orderBy(asc(schema.documentReadingJobs.id));
  let job: typeof schema.documentReadingJobs.$inferSelect | null = null;
  for (const candidate of jobs) {
    if (
      !candidate.claimedAt ||
      now - candidate.claimedAt.getTime() > CLAIM_TTL_MS
    ) {
      job = candidate;
      break;
    }
  }
  if (!job) return idleWorkerResult(jobs.length, jobs.length > 0);
  const claimed = job;
  const token = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  await db
    .update(schema.documentReadingJobs)
    .set({
      status: "running",
      claimToken: token,
      claimedAt: new Date(now),
      updatedAt: new Date(now),
    })
    .where(eq(schema.documentReadingJobs.id, claimed.id));

  const finishWithError = async (rawMessage: string): Promise<WorkerResult> => {
    const transient = isTransientError(rawMessage);
    // Attempts count CONSECUTIVE failures of the same class: the stored
    // error of the previous failure is the operator message, which
    // classifies the same way its raw error did.
    const previousTransient = claimed.error
      ? isTransientError(claimed.error)
      : null;
    const attempts =
      previousTransient === transient ? claimed.attempts + 1 : 1;
    const failed = transient
      ? attempts >= MAX_TRANSIENT_ATTEMPTS
      : attempts >= MAX_STAGE_ATTEMPTS;
    const message = operatorErrorMessage(
      rawMessage,
      transient && failed,
      await pagesReadSoFar(db, claimed.documentId),
    );
    if (transient && !failed) {
      // Hold the claim for the backoff window: claimedAt is backdated so
      // the claim only "expires" (CLAIM_TTL_MS) once the wait has passed,
      // and no driver — page or background task — retries before that.
      const backoff = transientBackoffMs(attempts);
      const nowMs = Date.now();
      await db
        .update(schema.documentReadingJobs)
        .set({
          status: "running",
          error: message,
          attempts,
          claimedAt: new Date(nowMs - (CLAIM_TTL_MS - backoff)),
          heartbeatAt: new Date(nowMs),
          updatedAt: new Date(nowMs),
        })
        .where(eq(schema.documentReadingJobs.id, claimed.id));
    } else {
      await db
        .update(schema.documentReadingJobs)
        .set({
          status: failed ? "failed" : "running",
          error: message,
          attempts,
          claimToken: null,
          claimedAt: null,
          heartbeatAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.documentReadingJobs.id, claimed.id));
    }
    return {
      processed: false,
      busy: false,
      active_jobs: await countActiveJobs(db),
      document_id: claimed.documentId,
      stage: "none",
      pages_read: 0,
      total_pages: 0,
      reading_complete: false,
      job_status: failed ? "failed" : "running",
      error: message,
    };
  };

  const releaseClaim = async (): Promise<void> => {
    await db
      .update(schema.documentReadingJobs)
      .set({
        error: null,
        attempts: 0,
        claimToken: null,
        claimedAt: null,
        heartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.documentReadingJobs.id, claimed.id));
  };

  try {
    const docRows = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.id, claimed.documentId))
      .limit(1);
    const doc = docRows[0];
    if (!doc) {
      return await finishWithError(
        "O desenho deste trabalho de leitura não existe mais.",
      );
    }

    const existing = await db
      .select({ id: schema.documentReadings.id })
      .from(schema.documentReadings)
      .where(eq(schema.documentReadings.documentId, doc.id))
      .limit(1);
    if (existing[0]) {
      // The reading was saved by another driver (e.g. the browser flow):
      // just close the job. The file bytes stay (retention policy
      // 2026-12-08) so the folha viewer can render the pages — and if
      // that other driver left no stored page images behind (the
      // 2026-12-21 UNIFILAR GERADORES case: reading saved, folha links
      // dead), start the page-image backfill now instead of leaving
      // the gap for the operator to find.
      await cleanupAfterReading(db, doc.id);
      try {
        await ensurePageImageBackfill(ctx, doc);
      } catch {
        // Best-effort, as in persistDocumentReading.
      }
      ctx.invalidateQueries();
      return {
        processed: true,
        busy: false,
        active_jobs: await countActiveJobs(db),
        document_id: doc.id,
        stage: "complete",
        pages_read: doc.pageCount,
        total_pages: doc.pageCount,
        reading_complete: true,
        job_status: "done",
        error: null,
      };
    }

    // A duplicate (by content) of an already-complete caderno never
    // occupies the reading queue: close its job without reading a page.
    const { health: docHealth } = await sessionDocumentHealth(
      db,
      doc.sessionId,
    );
    if (docHealth.get(doc.id)?.nonBlocking) {
      await cleanupAfterReading(db, doc.id);
      ctx.invalidateQueries();
      return {
        processed: true,
        busy: false,
        active_jobs: await countActiveJobs(db),
        document_id: doc.id,
        stage: "complete",
        pages_read: 0,
        total_pages: doc.pageCount,
        reading_complete: false,
        job_status: "duplicate",
        error: null,
      };
    }

    const fileRows = await db
      .select()
      .from(schema.documentFiles)
      .where(
        and(
          eq(schema.documentFiles.documentId, doc.id),
          eq(schema.documentFiles.complete, 1),
        ),
      )
      .limit(1);
    if (!fileRows[0]) {
      return await finishWithError(
        "O arquivo deste desenho não está salvo no servidor — anexe o desenho novamente para a leitura em segundo plano poder continuar.",
      );
    }

    const stageRows = await db
      .select()
      .from(schema.documentReadingStages)
      .where(eq(schema.documentReadingStages.documentId, doc.id));
    const chunkFindings = new Map<number, string>();
    const batchFindings = new Map<number, string>();
    for (const s of stageRows) {
      if (s.kind === "chunk") chunkFindings.set(s.chunkIndex, s.findings);
      else batchFindings.set(s.chunkIndex, s.findings);
    }
    const chunkCount = Math.max(
      1,
      Math.ceil(doc.pageCount / PAGES_PER_STAGE),
    );
    let missingChunk = -1;
    for (let i = 0; i < chunkCount; i++) {
      if (!chunkFindings.has(i)) {
        missingChunk = i;
        break;
      }
    }

    if (missingChunk >= 0) {
      const from = missingChunk * PAGES_PER_STAGE + 1;
      const to = Math.min(from + PAGES_PER_STAGE - 1, doc.pageCount);
      const images = await convertStagePages(ctx, db, doc, from, to);
      // The pages converted for this stage are ALSO stored durably
      // (document_page_images): the folha viewer serves them later with
      // no privileged render at all — re-rendering on every open is
      // what kept breaking the diagnosis page links (ECONNRESET).
      await saveStoredPageImages(db, claimed.sessionId, doc, from, images);
      const { contextBlock } = await buildContextBlock(
        ctx,
        claimed.sessionId,
        INVENTORY_QUESTION,
        null,
      );
      const result = await runInference(
        ctx,
        inventoryStagePrompt(
          contextBlock,
          missingChunk,
          chunkCount,
          from,
          to,
          doc.pageCount,
        ),
        images,
        240,
      );
      await db
        .delete(schema.documentReadingStages)
        .where(
          and(
            eq(schema.documentReadingStages.documentId, doc.id),
            eq(schema.documentReadingStages.chunkIndex, missingChunk),
            eq(schema.documentReadingStages.kind, "chunk"),
          ),
        );
      await db.insert(schema.documentReadingStages).values({
        sessionId: claimed.sessionId,
        documentId: doc.id,
        chunkIndex: missingChunk,
        kind: "chunk",
        findings: result.markdown,
      });
      chunkFindings.set(missingChunk, result.markdown);
      const pagesRead = pagesCoveredByChunks(
        chunkFindings.keys(),
        doc.pageCount,
      );
      await releaseClaim();
      return {
        processed: true,
        busy: false,
        active_jobs: await countActiveJobs(db),
        document_id: doc.id,
        stage: "chunk",
        pages_read: pagesRead,
        total_pages: doc.pageCount,
        reading_complete: false,
        job_status: "running",
        error: null,
      };
    }

    // Every page group is read: consolidate (large cadernos) and save.
    const orderedChunks: string[] = [];
    for (let i = 0; i < chunkCount; i++) {
      orderedChunks.push(chunkFindings.get(i) ?? "");
    }
    if (orderedChunks.length > MAX_FINAL_BLOCKS) {
      const batches: string[][] = [];
      for (let i = 0; i < orderedChunks.length; i += FINDINGS_PER_BATCH) {
        batches.push(orderedChunks.slice(i, i + FINDINGS_PER_BATCH));
      }
      let missingBatch = -1;
      for (let b = 0; b < batches.length; b++) {
        if (!batchFindings.has(b)) {
          missingBatch = b;
          break;
        }
      }
      if (missingBatch >= 0) {
        const { contextBlock } = await buildContextBlock(
          ctx,
          claimed.sessionId,
          INVENTORY_QUESTION,
          null,
        );
        const result = await runInference(
          ctx,
          consolidatePrompt(
            contextBlock,
            "inventory",
            missingBatch,
            batches.length,
            batches[missingBatch] ?? [],
          ),
          [],
          240,
        );
        await db
          .delete(schema.documentReadingStages)
          .where(
            and(
              eq(schema.documentReadingStages.documentId, doc.id),
              eq(schema.documentReadingStages.chunkIndex, missingBatch),
              eq(schema.documentReadingStages.kind, "batch"),
            ),
          );
        await db.insert(schema.documentReadingStages).values({
          sessionId: claimed.sessionId,
          documentId: doc.id,
          chunkIndex: missingBatch,
          kind: "batch",
          findings: result.markdown,
        });
        await releaseClaim();
        return {
          processed: true,
          busy: false,
          active_jobs: await countActiveJobs(db),
          document_id: doc.id,
          stage: "batch",
          pages_read: doc.pageCount,
          total_pages: doc.pageCount,
          reading_complete: false,
          job_status: "running",
          error: null,
        };
      }
      const blocks = batches.map(
        (_, b) =>
          `--- Inventário consolidado — lote ${b + 1} de ${batches.length} ---\n${batchFindings.get(b) ?? ""}`,
      );
      await persistDocumentReading(
        ctx,
        db,
        claimed.sessionId,
        doc.id,
        doc.pageCount,
        blocks,
      );
    } else {
      const blocks = orderedChunks.map((f, i) => {
        const from = i * PAGES_PER_STAGE + 1;
        const to = Math.min(from + PAGES_PER_STAGE - 1, doc.pageCount);
        return `--- Páginas ${from} a ${to} ---\n${f}`;
      });
      await persistDocumentReading(
        ctx,
        db,
        claimed.sessionId,
        doc.id,
        doc.pageCount,
        blocks,
      );
    }
    ctx.invalidateQueries();
    return {
      processed: true,
      busy: false,
      active_jobs: await countActiveJobs(db),
      document_id: doc.id,
      stage: "complete",
      pages_read: doc.pageCount,
      total_pages: doc.pageCount,
      reading_complete: true,
      job_status: "done",
      error: null,
    };
  } catch (e) {
    return await finishWithError(
      e instanceof Error ? e.message : String(e),
    );
  }
}

const pageImageArg = z.object({
  dataBase64: z.string().min(1).max(6_000_000),
  mimeType: z.string(),
  caption: z.string().max(300),
});

const focusArg = z
  .enum(["multimetro", "resolucao", "localizacao", "material"])
  .nullable()
  .default(null);

// Extraction mode: "question" extracts findings relevant to the operator's
// current question (legacy per-question flow); "inventory" extracts the
// COMPLETE technical inventory of the pages, independent of any specific
// alarm — the one-time reading that is saved per document and reused by
// every later question (see the read-once note above).
const modeArg = z.enum(["question", "inventory"]).default("question");

const turnResponse = z.object({
  turn_id: z.number(),
  markdown: z.string(),
  created_at: z.string(),
});

const chatMessageRow = z.object({
  id: z.number(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  attachment_name: z.string().nullable(),
  attachment_kind: z.string().nullable(),
  created_at: z.string(),
});

type ChatMessageRow = z.infer<typeof chatMessageRow>;

function toChatMessageRow(m: {
  id: number;
  role: "user" | "assistant";
  content: string;
  attachmentName: string | null;
  attachmentKind: "pdf" | "image" | null;
  createdAt: Date;
}): ChatMessageRow {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    attachment_name: m.attachmentName,
    attachment_kind: m.attachmentKind,
    created_at: m.createdAt.toISOString(),
  };
}

export const Actions = {
  createSession: defineAction({
    description:
      "Creates a diagnostic session, optionally registering the first attached drawings.",
    request: z.object({
      title: z.string().trim().max(160).optional(),
      documents: z.array(docMeta).max(12).default([]),
    }),
    response: z.object({
      session_id: z.number(),
      document_ids: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const firstDoc = args.documents[0];
      const title =
        args.title ??
        (firstDoc ? firstDoc.name : "Nova sessão de diagnóstico");
      const inserted = await db
        .insert(schema.sessions)
        .values({ title })
        .returning({ id: schema.sessions.id });
      const session = inserted[0];
      if (!session) throw new Error("Não foi possível criar a sessão.");
      let documentIds: number[] = [];
      if (args.documents.length > 0) {
        const insertedDocs = await db
          .insert(schema.documents)
          .values(
            args.documents.map((d) => ({
              sessionId: session.id,
              name: d.name,
              kind: d.kind,
              pageCount: d.pageCount,
            })),
          )
          .returning({ id: schema.documents.id });
        documentIds = insertedDocs.map((d) => d.id);
      }
      ctx.invalidateQueries();
      return { session_id: session.id, document_ids: documentIds };
    },
  }),

  addDocuments: defineAction({
    description:
      "Registers the next drawings in the sequence on an existing session, keeping its analysis history.",
    request: z.object({
      session_id: z.number().int().positive(),
      documents: z.array(docMeta).min(1).max(12),
    }),
    response: z.object({
      ok: z.literal(true),
      document_ids: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const found = await db
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, args.session_id))
        .limit(1);
      if (!found[0]) throw new Error("Sessão não encontrada.");
      const insertedDocs = await db
        .insert(schema.documents)
        .values(
          args.documents.map((d) => ({
            sessionId: args.session_id,
            name: d.name,
            kind: d.kind,
            pageCount: d.pageCount,
          })),
        )
        .returning({ id: schema.documents.id });
      ctx.invalidateQueries();
      return {
        ok: true as const,
        document_ids: insertedDocs.map((d) => d.id),
      };
    },
  }),

  analyzeFault: defineAction({
    description:
      "Runs the specialist AI diagnosis from the operator's alarm text alone (no diagram pages attached), validates it behind the quality gate (five sections, both certainty labels, resolvable page citations, no external-reference link; one automatic repair attempt, otherwise nothing is saved as complete) and saves the turn to the session history.",
    request: z.object({
      session_id: z.number().int().positive(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
    }),
    response: turnResponse,
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const { contextBlock, priorTurnCount, maxDocPage } =
        await buildContextBlock(
          ctx,
          args.session_id,
          args.question,
          args.focus,
        );
      const markdown = await generateDiagnosis(
        ctx,
        `${contextBlock}

Nenhuma página de desenho foi anexada a esta consulta. Responda em Português (Brasil), em Markdown, seguindo exatamente o FORMATO OBRIGATÓRIO DE RESPOSTA das suas instruções, com o conhecimento geral de PCH/UHE; quando a localização exata depender do projeto, peça o caderno correto, conforme suas diretrizes. Seja completo, mas ENXUTO: no máximo cerca de 5.500 caracteres, sem repetir a mesma informação em várias seções.`,
        { expectedPages: null, maxPage: maxDocPage },
      );
      return await saveTurn(
        ctx,
        args.session_id,
        args.question,
        args.focus,
        markdown,
        priorTurnCount === 0,
      );
    },
  }),

  extractPages: defineAction({
    description:
      "Vision pass over at most 2 diagram pages. In 'question' mode it extracts telegraphic findings (max ~250 words) relevant to the operator's alarm; in 'inventory' mode it extracts the COMPLETE technical inventory of the pages (max ~300 words), independent of any alarm — the one-time reading saved per document and reused by every later question. One small, short-output inference call per request, so long cadernos never hit the inference time limit; the client calls it once per page group, retries automatically and splits a failing group into single pages. When document_id is given in inventory mode, the page images of this stage are ALSO stored durably (document_page_images) — the browser already rendered and uploaded them for the reading, so the folha viewer never depends on re-rendering them later.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive().optional(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
      mode: modeArg,
      chunk_index: z.number().int().min(0).max(249),
      chunk_count: z.number().int().min(1).max(250),
      page_from: z.number().int().min(1).max(500),
      page_to: z.number().int().min(1).max(500),
      total_pages: z.number().int().min(1).max(500),
      images: z.array(pageImageArg).min(1).max(2),
    }),
    response: z.object({ findings: z.string() }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      for (const img of args.images) {
        if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
          throw new Error(
            "Formato de imagem não suportado. Envie páginas em JPG ou PNG.",
          );
        }
      }
      const { contextBlock } = await buildContextBlock(
        ctx,
        args.session_id,
        args.question,
        args.focus,
      );
      const stagePrompt =
        args.mode === "inventory"
          ? inventoryStagePrompt(
              contextBlock,
              args.chunk_index,
              args.chunk_count,
              args.page_from,
              args.page_to,
              args.total_pages,
            )
          : questionStagePrompt(
              contextBlock,
              args.chunk_index,
              args.chunk_count,
              args.page_from,
              args.page_to,
              args.total_pages,
            );
      const result = await runInference(ctx, stagePrompt, args.images, 240);
      // Durable page images from the browser-driven reading: these
      // exact images (1350px JPEG, rendered by pdf.js in the browser)
      // are what the folha viewer serves later. Storing them here —
      // they already crossed the wire for the extraction — means a
      // caderno read in the browser leaves complete folha images
      // behind even if server-side conversion is unavailable
      // (2026-12-21: reading saved, zero images stored, every folha
      // link failed). Best-effort: a store failure never fails the
      // extraction; the backfill covers any gap.
      if (args.document_id != null && args.mode === "inventory") {
        try {
          const doc = await assertDocumentInSession(
            ctx,
            args.session_id,
            args.document_id,
          );
          const db = ctx.db<typeof schema>();
          await saveStoredPageImages(
            db,
            args.session_id,
            doc,
            args.page_from,
            args.images.map((img) => ({
              dataBase64: img.dataBase64,
              mimeType: img.mimeType,
              caption: img.caption,
            })),
          );
        } catch {
          // See above: the backfill fills any missing page image.
        }
      }
      return { findings: result.markdown };
    },
  }),

  integrateFindings: defineAction({
    description:
      "Consolidates one batch of telegraphic per-page findings (from extractPages) into a single compact findings block, preserving every technical datum. Text-only call; used for large cadernos so the final diagnosis call stays small no matter how many pages were read. Mode 'inventory' consolidates a document's one-time saved reading; mode 'question' consolidates findings for the current question.",
    request: z.object({
      session_id: z.number().int().positive(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
      mode: modeArg,
      batch_index: z.number().int().min(0).max(99),
      batch_count: z.number().int().min(1).max(100),
      partials: z.array(z.string().min(1).max(20000)).min(1).max(12),
    }),
    response: z.object({ findings: z.string() }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const { contextBlock } = await buildContextBlock(
        ctx,
        args.session_id,
        args.question,
        args.focus,
      );
      const result = await runInference(
        ctx,
        consolidatePrompt(
          contextBlock,
          args.mode,
          args.batch_index,
          args.batch_count,
          args.partials,
        ),
        [],
        240,
      );
      return { findings: result.markdown };
    },
  }),

  finalizeDiagnosis: defineAction({
    description:
      "Integrates the per-page findings extracted by extractPages (consolidated by integrateFindings first, for large cadernos) into the final 5-section diagnosis (text-only inference call, no images), validates it behind the quality gate (declared coverage vs total_pages, five sections, both certainty labels, page citations resolving to existing folhas, no external-reference link; one automatic repair attempt, otherwise nothing is saved as complete) and saves the turn to the session history.",
    request: z.object({
      session_id: z.number().int().positive(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
      total_pages: z.number().int().min(1).max(500),
      partials: z.array(z.string().min(1).max(20000)).min(1).max(12),
    }),
    response: turnResponse,
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const { contextBlock, priorTurnCount, maxDocPage } =
        await buildContextBlock(
          ctx,
          args.session_id,
          args.question,
          args.focus,
        );
      const findings = args.partials
        .map((p, i) => `--- Constatações da etapa ${i + 1} ---\n${p}`)
        .join("\n\n");
      const markdown = await generateDiagnosis(
        ctx,
        `${contextBlock}

CONSTATAÇÕES EXTRAÍDAS DE TODAS AS PÁGINAS ANEXADAS (${args.total_pages} páginas/fotos no total, lidas integralmente em ${args.partials.length} bloco(s) de constatações):
${findings}

Produza agora o DIAGNÓSTICO FINAL COMPLETO integrando as constatações acima.

CONFIRMAÇÃO DE COBERTURA (obrigatória): abra a seção 1 informando que o caderno foi lido integralmente — ${args.total_pages} páginas analisadas — antes de apresentar o diagnóstico. Se o alarme, circuito ou componente procurado não constar de nenhuma constatação, escreva "não localizado nas ${args.total_pages} páginas lidas" (nunca "não existe no caderno") e peça o caderno correspondente, conforme suas diretrizes.

Responda em Português (Brasil), em Markdown, seguindo exatamente o FORMATO OBRIGATÓRIO DE RESPOSTA das suas instruções. Seja completo, mas ENXUTO: no máximo cerca de 5.500 caracteres, indo direto aos dados (folha, borne, contato, procedimento) e sem repetir a mesma informação em várias seções. Baseie cada afirmação técnica (folha, coordenada, borne, contato, código de material) somente no que estiver registrado nas constatações; quando algo não constar em nenhuma constatação, diga isso claramente e peça o desenho correto, conforme suas diretrizes.`,
        { expectedPages: args.total_pages, maxPage: maxDocPage },
      );
      return await saveTurn(
        ctx,
        args.session_id,
        args.question,
        args.focus,
        markdown,
        priorTurnCount === 0,
      );
    },
  }),

  saveDocumentReading: defineAction({
    description:
      "Saves the one-time full technical reading (inventory findings blocks) of one document of a session, replacing any previous reading of that document. Later questions of the session — including after it is resumed from the history — reuse these blocks instead of re-reading the drawing's pages.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      total_pages: z.number().int().min(1).max(500),
      blocks: z.array(z.string().min(1).max(20000)).min(1).max(24),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      await assertDocumentInSession(ctx, args.session_id, args.document_id);
      const db = ctx.db<typeof schema>();
      // persistDocumentReading also clears the document's stages and
      // closes any background reading job for it. The uploaded file
      // bytes are KEPT (retention policy 2026-12-08) so the folha
      // viewer can render the document's pages from them.
      await persistDocumentReading(
        ctx,
        db,
        args.session_id,
        args.document_id,
        args.total_pages,
        args.blocks,
      );
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  saveReadingStage: defineAction({
    description:
      "Saves the findings of ONE completed stage (a group of at most 2 pages) of a document's one-time reading that is still in progress, replacing any previous save of the same stage. If the reading is interrupted, the next attempt resumes from the saved stages instead of re-reading those pages.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      chunk_index: z.number().int().min(0).max(249),
      findings: z.string().min(1).max(20000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const owned = await db
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.id, args.document_id),
            eq(schema.documents.sessionId, args.session_id),
          ),
        )
        .limit(1);
      if (!owned[0]) throw new Error("Desenho não encontrado nesta sessão.");
      await db
        .delete(schema.documentReadingStages)
        .where(
          and(
            eq(schema.documentReadingStages.documentId, args.document_id),
            eq(schema.documentReadingStages.chunkIndex, args.chunk_index),
            eq(schema.documentReadingStages.kind, "chunk"),
          ),
        );
      await db.insert(schema.documentReadingStages).values({
        sessionId: args.session_id,
        documentId: args.document_id,
        chunkIndex: args.chunk_index,
        kind: "chunk",
        findings: args.findings,
      });
      return { ok: true as const };
    },
  }),

  getDocumentReadings: defineAction({
    description:
      "Returns the saved one-time readings of a session's documents (findings blocks per document, in order), so a question can be answered from them without re-reading any drawing — plus the saved stages of readings still in progress, so an interrupted reading resumes at the first unread page group instead of starting over.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({
      readings: z.array(
        z.object({
          document_id: z.number(),
          total_pages: z.number(),
          blocks: z.array(z.string()),
        }),
      ),
      stages: z.array(
        z.object({
          document_id: z.number(),
          chunk_index: z.number(),
          findings: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.documentReadings)
        .where(eq(schema.documentReadings.sessionId, args.session_id))
        .orderBy(
          asc(schema.documentReadings.documentId),
          asc(schema.documentReadings.blockIndex),
        );
      const byDoc = new Map<
        number,
        { document_id: number; total_pages: number; blocks: string[] }
      >();
      for (const r of rows) {
        let entry = byDoc.get(r.documentId);
        if (!entry) {
          entry = {
            document_id: r.documentId,
            total_pages: r.totalPages,
            blocks: [],
          };
          byDoc.set(r.documentId, entry);
        }
        entry.blocks.push(r.findings);
      }
      const stageRows = await db
        .select()
        .from(schema.documentReadingStages)
        .where(
          and(
            eq(schema.documentReadingStages.sessionId, args.session_id),
            // Only page-chunk stages seed a resumed reading; "batch" rows
            // belong to the background worker's consolidation and are not
            // page findings.
            eq(schema.documentReadingStages.kind, "chunk"),
          ),
        )
        .orderBy(
          asc(schema.documentReadingStages.documentId),
          asc(schema.documentReadingStages.chunkIndex),
        );
      return {
        readings: [...byDoc.values()],
        stages: stageRows.map((s) => ({
          document_id: s.documentId,
          chunk_index: s.chunkIndex,
          findings: s.findings,
        })),
      };
    },
  }),

  uploadDocumentFileChunk: defineAction({
    description:
      "Stores one base64 slice of a drawing's original file (PDF or photo) on the server. The browser uploads the file in slices right after attaching it, so the server holds the bytes and the background pipeline can convert and read the drawing after the operator leaves the page. Slices are cut on 3-byte boundaries and reassembled by concatenation in chunk order. The bytes are kept after the reading completes (retention policy 2026-12-08) so diagnosis folha links can render the page; they are deleted only when the session is deleted.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      chunk_index: z.number().int().min(0).max(79),
      data_base64: z.string().min(1).max(600_000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      await assertDocumentInSession(ctx, args.session_id, args.document_id);
      const db = ctx.db<typeof schema>();
      const fileRows = await db
        .select()
        .from(schema.documentFiles)
        .where(eq(schema.documentFiles.documentId, args.document_id))
        .limit(1);
      if (!fileRows[0]) {
        await db.insert(schema.documentFiles).values({
          sessionId: args.session_id,
          documentId: args.document_id,
        });
      }
      await db
        .delete(schema.documentFileChunks)
        .where(
          and(
            eq(schema.documentFileChunks.documentId, args.document_id),
            eq(schema.documentFileChunks.chunkIndex, args.chunk_index),
          ),
        );
      await db.insert(schema.documentFileChunks).values({
        documentId: args.document_id,
        chunkIndex: args.chunk_index,
        data: args.data_base64,
      });
      return { ok: true as const };
    },
  }),

  completeDocumentFileUpload: defineAction({
    description:
      "Confirms that every slice of a drawing's file arrived (chunk count matches), marks the stored file complete (eligible for the background conversion+reading pipeline), stores the file's SHA-256 content hash, and — when the content is identical to a document that already has a complete reading and complete page images — reuses that reading and those images instead of re-reading (reused_from_document_id).",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      total_chunks: z.number().int().min(1).max(80),
      byte_size: z.number().int().positive().max(45_000_000),
    }),
    response: z.object({
      ok: z.literal(true),
      reused_from_document_id: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const doc = await assertDocumentInSession(
        ctx,
        args.session_id,
        args.document_id,
      );
      const db = ctx.db<typeof schema>();
      const chunks = await db
        .select({ id: schema.documentFileChunks.id })
        .from(schema.documentFileChunks)
        .where(eq(schema.documentFileChunks.documentId, args.document_id));
      if (chunks.length !== args.total_chunks) {
        throw new Error(
          `O envio do arquivo ficou incompleto (${chunks.length} de ${args.total_chunks} partes recebidas). Tente anexar o desenho novamente.`,
        );
      }
      await db
        .update(schema.documentFiles)
        .set({
          totalChunks: args.total_chunks,
          byteSize: args.byte_size,
          complete: 1,
        })
        .where(eq(schema.documentFiles.documentId, args.document_id));
      // Content identity (rodada 1): hash the bytes just confirmed and
      // store it on the document. If the same content already has a
      // complete reading + complete images (in this session, confirmed
      // by content, or in another session with a stored hash), reuse
      // them — the caderno is never re-read for being attached twice.
      let reusedFrom: number | null = null;
      try {
        legacyHashCache.delete(args.document_id);
        const hash = await computeContentHash(db, args.document_id);
        if (hash) {
          await db
            .update(schema.documents)
            .set({ contentHash: hash })
            .where(eq(schema.documents.id, args.document_id));
          const sessionDocs = await db
            .select()
            .from(schema.documents)
            .where(eq(schema.documents.sessionId, args.session_id))
            .orderBy(asc(schema.documents.id));
          const inputs = await documentHealthInputs(db, sessionDocs, true);
          const keeperInput = inputs.find(
            (i) =>
              i.documentId !== args.document_id &&
              i.contentHash === hash &&
              i.hasReading &&
              i.imagesSaved >= i.pageCount,
          );
          let keeperId = keeperInput?.documentId ?? null;
          if (keeperId == null) {
            const others = await db
              .select()
              .from(schema.documents)
              .where(eq(schema.documents.contentHash, hash))
              .orderBy(asc(schema.documents.id));
            const candidates = others.filter(
              (d) => d.id !== args.document_id,
            );
            if (candidates.length > 0) {
              const otherInputs = await documentHealthInputs(
                db,
                candidates,
                false,
              );
              keeperId =
                otherInputs.find(
                  (i) => i.hasReading && i.imagesSaved >= i.pageCount,
                )?.documentId ?? null;
            }
          }
          const alreadyRead = inputs.find(
            (i) => i.documentId === args.document_id,
          )?.hasReading;
          if (keeperId != null && !alreadyRead) {
            await reuseCompleteDocument(
              db,
              args.session_id,
              args.document_id,
              keeperId,
            );
            reusedFrom = keeperId;
          }
        }
      } catch {
        // Hash/reuse is an optimisation over the normal pipeline: on
        // any failure the document simply follows the usual reading.
        void doc;
      }
      ctx.invalidateQueries();
      return { ok: true as const, reused_from_document_id: reusedFrom };
    },
  }),

  startDocumentReading: defineAction({
    description:
      "Starts (or resumes) the background conversion+reading job of one document whose file bytes are stored on the server: creates the job and spawns the background agent task that drives processReadingJobs until the one-time reading is saved. Idempotent — a document that already has a reading, a job with a recent heartbeat, or a duplicate (by content hash) of an already-complete caderno in the session is left alone (job_status 'duplicate': it never blocks a consultation).",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      restart: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.literal(true),
      started: z.boolean(),
      job_status: z.string(),
    }),
    async handler(ctx, args) {
      const doc = await assertDocumentInSession(
        ctx,
        args.session_id,
        args.document_id,
      );
      const db = ctx.db<typeof schema>();
      const reading = await db
        .select({ id: schema.documentReadings.id })
        .from(schema.documentReadings)
        .where(eq(schema.documentReadings.documentId, args.document_id))
        .limit(1);
      if (reading[0]) {
        return { ok: true as const, started: false, job_status: "done" };
      }
      // A failed/incomplete DUPLICATE of a caderno that is already
      // complete in this session (same content hash) never enters the
      // background-reading path: it cannot block or delay a consultation
      // (document 18 beside the complete document 17).
      const { health } = await sessionDocumentHealth(db, args.session_id);
      if (health.get(args.document_id)?.nonBlocking) {
        return {
          ok: true as const,
          started: false,
          job_status: "duplicate",
        };
      }
      const fileRows = await db
        .select()
        .from(schema.documentFiles)
        .where(
          and(
            eq(schema.documentFiles.documentId, args.document_id),
            eq(schema.documentFiles.complete, 1),
          ),
        )
        .limit(1);
      if (!fileRows[0]) {
        throw new Error(
          "O arquivo deste desenho ainda não foi enviado ao servidor — a leitura em segundo plano não pode começar.",
        );
      }
      const jobRows = await db
        .select()
        .from(schema.documentReadingJobs)
        .where(eq(schema.documentReadingJobs.documentId, args.document_id))
        .orderBy(desc(schema.documentReadingJobs.id))
        .limit(1);
      const existing = jobRows[0];
      const STALE_MS = 10 * 60 * 1000;
      if (
        existing &&
        (existing.status === "queued" || existing.status === "running") &&
        !args.restart
      ) {
        const lastBeat = existing.heartbeatAt ?? existing.createdAt;
        if (Date.now() - lastBeat.getTime() < STALE_MS) {
          return {
            ok: true as const,
            started: false,
            job_status: existing.status,
          };
        }
      }
      if (existing) {
        await db
          .update(schema.documentReadingJobs)
          .set({
            status: "queued",
            error: null,
            attempts: 0,
            claimToken: null,
            claimedAt: null,
            heartbeatAt: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.documentReadingJobs.id, existing.id));
      } else {
        const inserted = await db
          .insert(schema.documentReadingJobs)
          .values({
            sessionId: args.session_id,
            documentId: args.document_id,
            status: "queued",
          })
          .returning({ id: schema.documentReadingJobs.id });
        if (!inserted[0]) {
          throw new Error("Não foi possível criar o trabalho de leitura.");
        }
      }
      const dedupeKey = args.restart
        ? `hydrodiag-reading-doc-${args.document_id}-${Date.now()}`
        : `hydrodiag-reading-doc-${args.document_id}`;
      const spawned = await ctx.agent.spawnTask(
        `Tarefa em segundo plano do HydroDiag AI: concluir a LEITURA ÚNICA (inventário técnico completo) do desenho "${doc.name}" (document_id ${args.document_id}, ${doc.pageCount} página(s)) da sessão ${args.session_id}. O arquivo já está salvo no servidor; NÃO é preciso anexar nada nem falar com o usuário.

Procedimento: chame a ação processReadingJobs deste artefato repetidamente, sem argumentos. Cada chamada executa UMA etapa no servidor (conversão das próximas páginas + leitura por IA + salvamento da etapa) e devolve o estado: processed, busy, document_id, pages_read, total_pages, reading_complete, job_status, error. Aguarde alguns segundos entre uma chamada e outra. Continue chamando enquanto o document_id ${args.document_id} não estiver concluído — inclusive se uma chamada devolver busy=true (outro executor está numa etapa) ou se as etapas forem de outro documento (a fila é compartilhada).

Pare somente quando: (a) uma resposta indicar reading_complete=true para o document_id ${args.document_id}; ou (b) job_status="failed" para esse documento; ou (c) active_jobs=0 com processed=false por duas chamadas seguidas. Ao parar, relate em UMA frase o resultado final (leitura concluída com o total de páginas, ou o motivo da falha registrado em error). Não faça perguntas e não altere nenhum outro dado.`,
        { expectsAction: "processReadingJobs", dedupeKey },
      );
      ctx.invalidateQueries();
      return {
        ok: true as const,
        started: spawned.ok,
        job_status: "queued",
      };
    },
  }),

  processReadingJobs: defineAction({
    description:
      "Performs ONE stage of the background conversion+reading pipeline for the oldest pending document job: server-side conversion of the next page group (PDF via pdftoppm, photo via GraphicsMagick), the inventory extraction over those pages, and the stage save — or, when all pages are read, one consolidation batch or the final reading save. Called in a loop by the background agent task and by the open page; each call performs at most one small inference call.",
    request: z.object({}),
    response: workerResult,
    privileged: [
      privileged.appendFileChunk,
      privileged.convertPdfPages,
      privileged.convertImageFile,
    ],
    async handler(ctx) {
      return await runOneBackgroundStage(ctx);
    },
  }),

  startPageImageBackfill: defineAction({
    description:
      "Starts (or resumes) the background page-image BACKFILL of one document — or, without a document_id, of EVERY document that has its file bytes stored on the server AND a saved one-time reading but is still missing stored page images: creates a page-image job per document and spawns the background agent task that drives processPageImageJobs until every page image is stored. The backfill only RENDERS pages (no inference, no re-reading) so the folha viewer can serve them durably. Idempotent — a document whose images are complete, or whose backfill job is live, is left alone unless restart is requested.",
    request: z.object({
      session_id: z.number().int().positive().optional(),
      document_id: z.number().int().positive().optional(),
      restart: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.literal(true),
      started: z.number(),
      document_ids: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Candidate documents: stored file bytes (complete upload) AND a
      // saved reading AND at least one page without a stored image.
      let candidates: (typeof schema.documents.$inferSelect)[] = [];
      if (args.document_id != null) {
        if (args.session_id == null) {
          throw new Error(
            "Informe também a sessão ao pedir o preenchimento de um desenho específico.",
          );
        }
        const doc = await assertDocumentInSession(
          ctx,
          args.session_id,
          args.document_id,
        );
        candidates = [doc];
      } else {
        candidates = await db
          .select()
          .from(schema.documents)
          .orderBy(asc(schema.documents.id));
        if (args.session_id != null) {
          candidates = candidates.filter(
            (d) => d.sessionId === args.session_id,
          );
        }
      }
      const startedIds: number[] = [];
      let startedCount = 0;
      for (const doc of candidates) {
        const { queued, spawned } = await ensurePageImageBackfill(
          ctx,
          doc,
          args.restart,
        );
        if (!queued) continue;
        startedIds.push(doc.id);
        if (spawned) startedCount += 1;
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        started: startedCount,
        document_ids: startedIds,
      };
    },
  }),

  processPageImageJobs: defineAction({
    description:
      "Performs ONE step of the page-image backfill for the oldest pending job: renders the next group of pages that still have no stored image (PDF via pdftoppm, photo via GraphicsMagick — the same converters as the reading pipeline) and stores them in document_page_images. Makes NO inference call and never touches readings, turns or diagnoses. Called in a loop by the background agent task spawned by startPageImageBackfill.",
    request: z.object({}),
    response: pageImageWorkerResult,
    privileged: [
      privileged.appendFileChunk,
      privileged.convertPdfPages,
      privileged.convertImageFile,
    ],
    async handler(ctx) {
      return await runOnePageImageStage(ctx);
    },
  }),

  getReadingJobs: defineAction({
    description:
      "Returns, for every document of a session, whether its file bytes are stored on the server, whether its one-time reading is saved, its background reading job status/error (operator wording that reflects the real pages read — never 'pages already read are saved' when zero were read), how many pages the saved stages already cover, how many pages already have a durable stored image, and its health classification (complete / reading / failed / partial / pending / duplicate-by-content with non_blocking and removable flags) — the state the panel, the health badges and the analysis flow use.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({
      documents: z.array(
        z.object({
          document_id: z.number(),
          has_file: z.boolean(),
          has_reading: z.boolean(),
          job_status: z.string().nullable(),
          job_error: z.string().nullable(),
          pages_read: z.number(),
          total_pages: z.number(),
          images_saved: z.number(),
          images_job_status: z.string().nullable(),
          ...documentHealthFields,
        }),
      ),
    }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const db = ctx.db<typeof schema>();
      const { docs, inputs, health } = await sessionDocumentHealth(
        db,
        args.session_id,
      );
      const inputById = new Map(inputs.map((i) => [i.documentId, i]));
      const jobRows = await db
        .select()
        .from(schema.documentReadingJobs)
        .where(eq(schema.documentReadingJobs.sessionId, args.session_id))
        .orderBy(asc(schema.documentReadingJobs.id));
      const latestJob = new Map<
        number,
        typeof schema.documentReadingJobs.$inferSelect
      >();
      for (const j of jobRows) latestJob.set(j.documentId, j);
      return {
        documents: docs.map((d) => {
          const input = inputById.get(d.id);
          const job = latestJob.get(d.id);
          const pagesRead = input?.pagesRead ?? 0;
          return {
            document_id: d.id,
            has_file: input?.hasFile ?? false,
            has_reading: input?.hasReading ?? false,
            job_status: job?.status ?? null,
            // Sanitized on the way out, with the REAL pages read: jobs
            // that failed before this mapping hold the old wording
            // ("as páginas já lidas estão salvas") even at 0 pages —
            // the operator now reads the true state.
            job_error: job?.error
              ? operatorErrorMessage(
                  job.error,
                  job.status === "failed" && isTransientError(job.error),
                  pagesRead,
                )
              : null,
            pages_read: pagesRead,
            total_pages: d.pageCount,
            images_saved: input?.imagesSaved ?? 0,
            images_job_status: input?.imagesJobStatus ?? null,
            ...healthFields(health.get(d.id)),
          };
        }),
      };
    },
  }),

  savePageImages: defineAction({
    description:
      "Stores pre-rendered page images (1350px JPEG, base64 — the app converter's own parameters: pdftoppm -jpeg -scale-to 1350) of one document of a session in the durable page-image store (document_page_images), replacing any image already stored for those pages. Exists so the store can be filled even when the server's privileged conversion channel is unavailable (ECONNRESET): it makes NO privileged call and NO inference call, never re-reads the caderno and never touches readings, turns or diagnoses. Returns how many images this call saved and the document's total stored page images.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      images: z
        .array(
          z.object({
            page: z.number().int().min(1).max(500),
            data_base64: z.string().min(1).max(2_000_000),
          }),
        )
        .min(1)
        .max(100),
    }),
    response: z.object({ saved: z.number(), total_saved: z.number() }),
    async handler(ctx, args) {
      // assertDocumentInSession also proves the session exists: a
      // document row only matches when it belongs to that session.
      const doc = await assertDocumentInSession(
        ctx,
        args.session_id,
        args.document_id,
      );
      // Validate the whole batch before writing anything: every page
      // must belong to this document.
      for (const img of args.images) {
        if (img.page < 1 || img.page > doc.pageCount) {
          throw new Error(
            `Página ${img.page} fora do intervalo do documento (1 a ${doc.pageCount}).`,
          );
        }
      }
      const db = ctx.db<typeof schema>();
      // Same replace semantics as saveStoredPageImages: any image
      // already stored for the page is deleted before the insert.
      for (const img of args.images) {
        await db
          .delete(schema.documentPageImages)
          .where(
            and(
              eq(schema.documentPageImages.documentId, doc.id),
              eq(schema.documentPageImages.page, img.page),
            ),
          );
        await db.insert(schema.documentPageImages).values({
          sessionId: args.session_id,
          documentId: doc.id,
          page: img.page,
          dataBase64: img.data_base64,
        });
      }
      const total = await countStoredPageImages(db, doc.id);
      ctx.invalidateQueries();
      return { saved: args.images.length, total_saved: total };
    },
  }),

  getDocumentPageImage: defineAction({
    description:
      "Returns the rendered image (1350px JPEG, base64) of ONE page of a session document, for the folha viewer that diagnosis page/folha links open. PRIMARY source is the durable stored page image (document_page_images, saved during the reading — server conversion or the browser's own renders via extractPages — or by the page-image backfill) — served with NO privileged call. Only when no stored image exists does it fall back to rendering on the fly from the host render cache or the stored file bytes (kept after the reading completes — retention policy 2026-12-08; bytes cross to the converter in small slices), and a page rendered that way is stored for the next opens. When the page cannot be rendered right now but the file and the saved reading are on the server, it starts the page-image backfill and returns available=false with preparing=true so the viewer waits and retries — never a raw transport error. Returns available=false, preparing=false when no source has the page (e.g. a drawing attached before the retention policy, whose bytes were deleted after its reading). Never triggers a reading.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      page: z.number().int().min(1).max(500),
    }),
    response: pageImageResponse,
    privileged: [
      privileged.appendFileChunk,
      privileged.convertPdfPages,
      privileged.convertImageFile,
    ],
    async handler(ctx, args): Promise<z.infer<typeof pageImageResponse>> {
      const doc = await assertDocumentInSession(
        ctx,
        args.session_id,
        args.document_id,
      );
      const base = { document_name: doc.name, page_count: doc.pageCount };
      if (args.page > doc.pageCount) {
        return {
          available: false,
          preparing: false,
          data_base64: null,
          ...base,
        };
      }
      const db = ctx.db<typeof schema>();
      // Primary source: the durable stored page image. This is the
      // normal path for every caderno read or backfilled since the
      // page-image store exists — and the only one that cannot hit the
      // privileged channel at all.
      const stored = await getStoredPageImage(db, doc.id, args.page);
      if (stored) {
        return {
          available: true,
          preparing: false,
          data_base64: stored,
          ...base,
        };
      }
      // Last resort: render the page on the fly (host cache, or the
      // stored file bytes re-sent to the converter in slices). A page
      // rendered this way is stored, so the next open of the same page
      // takes the durable path above.
      try {
        const pages = await convertStagePages(
          ctx,
          db,
          doc,
          args.page,
          args.page,
        );
        const first = pages[0];
        if (!first) {
          return {
            available: false,
            preparing: false,
            data_base64: null,
            ...base,
          };
        }
        await saveStoredPageImages(db, args.session_id, doc, args.page, [
          first,
        ]);
        // Other pages of this caderno may still be missing: fill them
        // in the background so Anterior/Próxima never hit this path.
        try {
          await ensurePageImageBackfill(ctx, doc);
        } catch {
          // Best-effort.
        }
        return {
          available: true,
          preparing: false,
          data_base64: first.dataBase64,
          ...base,
        };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // The cache file is gone AND the stored bytes are gone (a drawing
        // attached before the 2026-12-08 retention policy, whose bytes
        // were deleted when its reading finished): the page simply
        // is not available server-side. That is an honest "no", not a
        // failure — the viewer explains it to the operator. (Matches
        // both "não encontrado" from the converter and "não foram
        // encontrados" from convertStagePages.)
        if (/encontrad/i.test(message)) {
          return {
            available: false,
            preparing: false,
            data_base64: null,
            ...base,
          };
        }
        // The render channel failed (transport reset, converter busy):
        // the reading and the file are safe on the server, so start
        // the backfill and tell the viewer to wait and retry — the
        // operator must never see a raw "falha de comunicação" for a
        // caderno that was already read (2026-12-21 report).
        let preparing = false;
        try {
          const { queued } = await ensurePageImageBackfill(ctx, doc);
          preparing = queued;
          if (!preparing) {
            // A live backfill may already be filling this document
            // (ensure left it alone): that still counts as preparing
            // while images are missing.
            const saved = await countStoredPageImages(db, doc.id);
            preparing = saved < doc.pageCount;
          }
        } catch {
          preparing = false;
        }
        return {
          available: false,
          preparing,
          data_base64: null,
          ...base,
        };
      }
    },
  }),

  sendChatMessage: defineAction({
    description:
      "Sends a follow-up chat message about the diagnosis already produced in this session. The model reads ONLY the saved diagnosis text and the chat history — never the original drawings — plus, when attached, the pages/photo the user just sent (up to 4 pages of a new drawing, CHOSEN by the operator before sending — each image caption names its page — or a field photo). Saves both the user message and the assistant reply.",
    request: z.object({
      session_id: z.number().int().positive(),
      message: z.string().trim().min(1).max(2000),
      attachment: z
        .object({
          name: z.string().trim().min(1).max(200),
          kind: z.enum(["pdf", "image"]),
          pages: z.array(pageImageArg).min(1).max(4),
        })
        .nullable()
        .default(null),
    }),
    response: z.object({
      reply: z.string(),
      user_message: chatMessageRow,
      assistant_message: chatMessageRow,
    }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const db = ctx.db<typeof schema>();
      const turns = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.sessionId, args.session_id))
        .orderBy(asc(schema.turns.id));
      if (turns.length === 0) {
        throw new Error(
          "Faça primeiro um diagnóstico nesta sessão para iniciar a conversa.",
        );
      }
      const attachment = args.attachment;
      if (attachment) {
        for (const img of attachment.pages) {
          if (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") {
            throw new Error(
              "Formato de imagem não suportado. Envie páginas em JPG ou PNG.",
            );
          }
        }
      }
      const priorChat = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.sessionId, args.session_id))
        .orderBy(asc(schema.chatMessages.id));

      const lastTurn = turns[turns.length - 1];
      if (!lastTurn) throw new Error("Diagnóstico não encontrado.");
      const earlierTurns = turns.slice(0, -1);
      const earlierBlock =
        earlierTurns.length > 0
          ? earlierTurns
              .map(
                (t, i) =>
                  `--- Diagnóstico anterior ${i + 1} (resumo) ---\nPergunta: ${t.question}\n${t.markdown.slice(0, 800)}`,
              )
              .join("\n\n")
          : "(nenhum diagnóstico anterior nesta sessão)";
      const diagnosisBlock = `DIAGNÓSTICO MAIS RECENTE DESTA SESSÃO (base da conversa — NÃO houve releitura dos desenhos originais):
Pergunta do operador: ${lastTurn.question}

${lastTurn.markdown.slice(0, 8000)}

DIAGNÓSTICOS ANTERIORES DA SESSÃO:
${earlierBlock}`;

      const historyBlock =
        priorChat.length > 0
          ? priorChat
              .slice(-20)
              .map(
                (m) =>
                  `${m.role === "user" ? "Operador" : "Especialista"}: ${m.content.slice(0, 1500)}${m.attachmentName ? ` [anexo: ${m.attachmentName}]` : ""}`,
              )
              .join("\n\n")
          : "(a conversa começa agora)";

      const attachmentBlock = attachment
        ? attachment.kind === "pdf"
          ? `\n\nANEXO DESTA MENSAGEM: o operador anexou um NOVO desenho em PDF ("${attachment.name}") e ESCOLHEU as páginas enviadas (no máximo 4 por mensagem): ${attachment.pages.map((pg) => pg.caption).join("; ")}. Leia SOMENTE essas páginas escolhidas — não presuma o conteúdo das demais páginas do PDF — e relacione o conteúdo ao diagnóstico em discussão (é, por exemplo, a folha externa do próximo desenho da sequência ou o caderno de outro painel).`
          : `\n\nANEXO DESTA MENSAGEM: o operador anexou uma FOTO DE CAMPO ("${attachment.name}") — a imagem anexada a esta chamada. Descreva o que ela mostra (componente, placa de identificação, leitura de instrumento, estado visível) e relacione ao diagnóstico em discussão.`
        : "";

      const result = await ctx.inference.complete(
        `CONVERSA DE ACOMPANHAMENTO PÓS-DIAGNÓSTICO — HydroDiag AI.

${diagnosisBlock}

HISTÓRICO DA CONVERSA ATÉ AQUI:
${historyBlock}

NOVA MENSAGEM DO OPERADOR:
"${args.message}"${attachmentBlock}

INSTRUÇÕES DESTA CONVERSA:
- Você está continuando a discussão SOBRE O DIAGNÓSTICO ACIMA. Os desenhos originais NÃO foram reenviados de propósito (para a conversa ser rápida): baseie-se no texto do diagnóstico e no histórico da conversa; NÃO invente folhas, bornes ou códigos que não constem do diagnóstico.
- Mantenha o foco nesta falha e neste painel. Se o operador sair do assunto, responda de forma breve e reconduza a conversa ao diagnóstico.
- Responda em Português (Brasil), em Markdown, de forma direta e prática, no formato de conversa (não repita as 5 seções do diagnóstico, a menos que o operador peça explicitamente um novo diagnóstico completo).
- Se a resposta depender de um detalhe do desenho que não está no diagnóstico, diga isso claramente e peça ao operador que anexe a página ou a foto correspondente aqui no chat.
- Mantenha os alertas de segurança (NR-10) quando a conversa envolver medição ou manobra em campo.`,
        {
          schema: z.object({ reply: z.string().min(1) }),
          system: SYSTEM_INSTRUCTION,
          images: (attachment?.pages ?? []).map((img) => ({
            dataBase64: img.dataBase64,
            mimeType: img.mimeType as "image/jpeg" | "image/png",
            caption: img.caption,
          })),
          timeout_secs: 240,
        },
      );

      const insertedUser = await db
        .insert(schema.chatMessages)
        .values({
          sessionId: args.session_id,
          role: "user",
          content: args.message,
          attachmentName: attachment?.name ?? null,
          attachmentKind: attachment?.kind ?? null,
        })
        .returning();
      const insertedAssistant = await db
        .insert(schema.chatMessages)
        .values({
          sessionId: args.session_id,
          role: "assistant",
          content: result.reply,
        })
        .returning();
      const userRow = insertedUser[0];
      const assistantRow = insertedAssistant[0];
      if (!userRow || !assistantRow) {
        throw new Error("Não foi possível salvar a mensagem.");
      }
      ctx.invalidateQueries();
      return {
        reply: result.reply,
        user_message: toChatMessageRow(userRow),
        assistant_message: toChatMessageRow(assistantRow),
      };
    },
  }),

  listChatMessages: defineAction({
    description:
      "Lists the follow-up chat messages of a session, oldest first.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({ messages: z.array(chatMessageRow) }),
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.sessionId, args.session_id))
        .orderBy(asc(schema.chatMessages.id));
      return { messages: rows.map(toChatMessageRow) };
    },
  }),

  getPageAnnotations: defineAction({
    description:
      "Returns the operator's saved folha markings of one document, grouped by page (rodada 2: markings persist on the server per session/document/page and are restored when the folha reopens). A page with no markings simply does not appear; a corrupt stored row is skipped, never an error that breaks the folha.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
    }),
    response: z.object({
      pages: z.array(
        z.object({
          page: z.number(),
          shapes: annotShapes,
          updated_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await assertDocumentInSession(ctx, args.session_id, args.document_id);
      const rows = await db
        .select()
        .from(schema.documentPageAnnotations)
        .where(
          eq(schema.documentPageAnnotations.documentId, args.document_id),
        )
        .orderBy(asc(schema.documentPageAnnotations.page));
      const pages = [];
      for (const row of rows) {
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(row.shapesJson);
        } catch {
          parsed = null;
        }
        const checked = annotShapes.safeParse(parsed);
        if (!checked.success || checked.data.length === 0) continue;
        pages.push({
          page: row.page,
          shapes: checked.data,
          updated_at: row.updatedAt.toISOString(),
        });
      }
      return { pages };
    },
  }),

  savePageAnnotations: defineAction({
    description:
      "Saves the final markings of ONE folha page (círculo/retângulo/seta/texto in image coordinates), replacing what was stored for that page; an empty list removes the page's markings. Called by the viewers as the operator marks, so leaving the viewer never loses work. Validates the document belongs to the session and the page exists in it.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
      page: z.number().int().positive().max(500),
      shapes: annotShapes,
    }),
    response: z.object({
      ok: z.literal(true),
      page: z.number(),
      shape_count: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const doc = await assertDocumentInSession(
        ctx,
        args.session_id,
        args.document_id,
      );
      if (args.page > doc.pageCount) {
        throw new Error(
          `A página ${args.page} não existe neste desenho (${doc.pageCount} páginas) — marcações não salvas.`,
        );
      }
      // Normalize: a text note keeps its words; other kinds never
      // carry text; an emptied note does not persist.
      const shapes = args.shapes.flatMap((s) => {
        if (s.kind === "text") {
          const text = (s.text ?? "").trim();
          return text ? [{ ...s, text }] : [];
        }
        const { text: _drop, ...rest } = s;
        return [rest];
      });
      const existing = await db
        .select({ id: schema.documentPageAnnotations.id })
        .from(schema.documentPageAnnotations)
        .where(
          and(
            eq(schema.documentPageAnnotations.documentId, args.document_id),
            eq(schema.documentPageAnnotations.page, args.page),
          ),
        )
        .limit(1);
      if (shapes.length === 0) {
        if (existing[0]) {
          await db
            .delete(schema.documentPageAnnotations)
            .where(eq(schema.documentPageAnnotations.id, existing[0].id));
        }
        return { ok: true as const, page: args.page, shape_count: 0 };
      }
      const values = {
        sessionId: args.session_id,
        documentId: args.document_id,
        page: args.page,
        shapesJson: JSON.stringify(shapes),
        shapeCount: shapes.length,
        updatedAt: new Date(),
      };
      if (existing[0]) {
        await db
          .update(schema.documentPageAnnotations)
          .set(values)
          .where(eq(schema.documentPageAnnotations.id, existing[0].id));
      } else {
        await db.insert(schema.documentPageAnnotations).values(values);
      }
      return {
        ok: true as const,
        page: args.page,
        shape_count: shapes.length,
      };
    },
  }),

  clearPageAnnotations: defineAction({
    description:
      "Deletes ALL saved folha markings of one document (every page). Only ever called after the operator confirms 'Limpar tudo' in the viewer; the drawing, its reading, images and diagnoses are untouched.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.literal(true),
      cleared_pages: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await assertDocumentInSession(ctx, args.session_id, args.document_id);
      const rows = await db
        .select({ id: schema.documentPageAnnotations.id })
        .from(schema.documentPageAnnotations)
        .where(
          eq(schema.documentPageAnnotations.documentId, args.document_id),
        );
      await db
        .delete(schema.documentPageAnnotations)
        .where(
          eq(schema.documentPageAnnotations.documentId, args.document_id),
        );
      ctx.invalidateQueries();
      return { ok: true as const, cleared_pages: rows.length };
    },
  }),

  listSessions: defineAction({
    description:
      "Lists past diagnostic sessions, newest first, with search (alarm, panel and drawing name — accent/case-insensitive, every term must match), health-state filter (complete/reading/failed/partial/pending/duplicate/empty) and offset pagination beyond the old 50-session ceiling. Each session carries its health badge and its drawings by name; a failed duplicate of a complete caderno does not drag the session down, and the duplicate filter finds exactly the sessions still carrying one.",
    request: z.object({
      limit: z.number().int().positive().max(100).default(20),
      offset: z.number().int().min(0).default(0),
      query: z.string().trim().max(200).default(""),
      health: z
        .enum([
          "all",
          "complete",
          "reading",
          "failed",
          "partial",
          "pending",
          "duplicate",
          "empty",
        ])
        .default("all"),
    }),
    response: z.object({
      sessions: z.array(sessionSummary),
      total: z.number(),
      has_more: z.boolean(),
      next_offset: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Search + health filter + pagination (rodada 3, item 7): the
      // classification needs every session's documents, and the
      // search needs titles, drawing names and turn texts — loaded
      // once here and decided by the pure helpers in history.ts.
      // Read-only: nothing in the stored data is touched.
      const rows = await db
        .select()
        .from(schema.sessions)
        .orderBy(desc(schema.sessions.id));
      const sessionIds = rows.map((r) => r.id);
      const allDocs =
        sessionIds.length > 0
          ? await db
              .select()
              .from(schema.documents)
              .where(inArray(schema.documents.sessionId, sessionIds))
              .orderBy(asc(schema.documents.id))
          : [];
      const allTurns =
        sessionIds.length > 0
          ? await db
              .select({
                sessionId: schema.turns.sessionId,
                question: schema.turns.question,
                markdown: schema.turns.markdown,
              })
              .from(schema.turns)
              .where(inArray(schema.turns.sessionId, sessionIds))
              .orderBy(asc(schema.turns.id))
          : [];
      const inputs = await documentHealthInputs(db, allDocs, true);
      const inputsBySession = new Map<number, DocumentHealthInput[]>();
      const docSession = new Map(allDocs.map((d) => [d.id, d.sessionId]));
      for (const input of inputs) {
        const sid = docSession.get(input.documentId);
        if (sid == null) continue;
        const list = inputsBySession.get(sid) ?? [];
        list.push(input);
        inputsBySession.set(sid, list);
      }
      const turnsBySession = new Map<number, typeof allTurns>();
      for (const t of allTurns) {
        const list = turnsBySession.get(t.sessionId) ?? [];
        list.push(t);
        turnsBySession.set(t.sessionId, list);
      }
      const summaries = rows.map((s) => {
        const docs = allDocs.filter((d) => d.sessionId === s.id);
        const sessionInputs = inputsBySession.get(s.id) ?? [];
        const health = sessionHealthBadge(sessionInputs);
        const docHealth = classifyDocuments(sessionInputs);
        const hasDuplicate = [...docHealth.values()].some(
          (h) => h.kind === "duplicate",
        );
        const trns = turnsBySession.get(s.id) ?? [];
        return {
          summary: {
            id: s.id,
            title: s.title,
            created_at: s.createdAt.toISOString(),
            document_count: docs.length,
            turn_count: trns.length,
            health_badge: health.badge,
            health_kind: health.kind,
            documents: docs.map((d) => ({
              id: d.id,
              name: d.name,
              page_count: d.pageCount,
              health_kind: docHealth.get(d.id)?.kind ?? "pending",
              health_badge:
                docHealth.get(d.id)?.badge ?? "sem leitura salva",
            })),
            has_duplicate: hasDuplicate,
          },
          searchable: {
            title: s.title,
            documentNames: docs.map((d) => d.name),
            turnTexts: trns.flatMap((t) => [t.question, t.markdown]),
          },
          healthKind: health.kind,
          hasDuplicate,
        };
      });
      const filtered = summaries.filter(
        (item) =>
          sessionMatchesHistorySearch(item.searchable, args.query) &&
          sessionMatchesHistoryHealth(
            { healthKind: item.healthKind, hasDuplicate: item.hasDuplicate },
            args.health as HistoryHealthFilter,
          ),
      );
      const page = paginateHistory(filtered, args.offset, args.limit);
      return {
        sessions: page.page.map((item) => item.summary),
        total: page.total,
        has_more: page.hasMore,
        next_offset: page.nextOffset,
      };
    },
  }),

  getSession: defineAction({
    description:
      "Returns one session with its registered drawings (each with its health classification and duplicate/removable flags), all diagnosis turns (each flagged when it predates the certeza × hipótese label standard — its text is never rewritten) and the session health badge.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({
      session: sessionSummary,
      documents: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          kind: z.string(),
          page_count: z.number(),
          ...documentHealthFields,
        }),
      ),
      turns: z.array(
        z.object({
          id: z.number(),
          question: z.string(),
          focus: z.string().nullable(),
          markdown: z.string(),
          created_at: z.string(),
          // Duplicate rule (2026-12-09): the newer COMPLETE diagnosis
          // of the same fault that supersedes this one, or null when
          // this diagnosis is the one kept.
          superseded_by: z
            .object({ turn_id: z.number(), created_at: z.string() })
            .nullable(),
          // True when the diagnosis carries neither certainty label:
          // saved before the certeza × hipótese standard. Badged in
          // the UI, never rewritten.
          pre_label_standard: z.boolean(),
        }),
      ),
      chat_messages: z.array(chatMessageRow),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.id, args.session_id))
        .limit(1);
      const s = rows[0];
      if (!s) throw new Error("Sessão não encontrada.");
      const docs = await db
        .select()
        .from(schema.documents)
        .where(eq(schema.documents.sessionId, s.id))
        .orderBy(asc(schema.documents.id));
      const trns = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.sessionId, s.id))
        .orderBy(asc(schema.turns.id));
      const chat = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.sessionId, s.id))
        .orderBy(asc(schema.chatMessages.id));
      const superseded = supersededByMap(trns);
      const { inputs, health } = await sessionDocumentHealth(db, s.id);
      const sessionHealth = sessionHealthBadge(inputs);
      return {
        session: {
          id: s.id,
          title: s.title,
          created_at: s.createdAt.toISOString(),
          document_count: docs.length,
          turn_count: trns.length,
          health_badge: sessionHealth.badge,
          health_kind: sessionHealth.kind,
          documents: docs.map((d) => ({
            id: d.id,
            name: d.name,
            page_count: d.pageCount,
            health_kind: health.get(d.id)?.kind ?? "pending",
            health_badge: health.get(d.id)?.badge ?? "sem leitura salva",
          })),
          has_duplicate: [...health.values()].some(
            (h) => h.kind === "duplicate",
          ),
        },
        chat_messages: chat.map(toChatMessageRow),
        documents: docs.map((d) => ({
          id: d.id,
          name: d.name,
          kind: d.kind,
          page_count: d.pageCount,
          ...healthFields(health.get(d.id)),
        })),
        turns: trns.map((t) => ({
          id: t.id,
          question: t.question,
          focus: t.focus,
          markdown: t.markdown,
          created_at: t.createdAt.toISOString(),
          superseded_by: superseded.get(t.id) ?? null,
          pre_label_standard: isPreLabelStandard(t.markdown),
        })),
      };
    },
  }),

  deleteSession: defineAction({
    description: "Deletes a diagnostic session with its drawings and turns.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const docRows = await db
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(eq(schema.documents.sessionId, args.session_id));
      const docIds = docRows.map((d) => d.id);
      if (docIds.length > 0) {
        await db
          .delete(schema.documentFileChunks)
          .where(inArray(schema.documentFileChunks.documentId, docIds));
        await db
          .delete(schema.documentPageImages)
          .where(inArray(schema.documentPageImages.documentId, docIds));
        await db
          .delete(schema.documentPageImageJobs)
          .where(inArray(schema.documentPageImageJobs.documentId, docIds));
      }
      await db
        .delete(schema.documentPageAnnotations)
        .where(
          eq(schema.documentPageAnnotations.sessionId, args.session_id),
        );
      await db
        .delete(schema.documentFiles)
        .where(eq(schema.documentFiles.sessionId, args.session_id));
      await db
        .delete(schema.documentReadingJobs)
        .where(eq(schema.documentReadingJobs.sessionId, args.session_id));
      await db
        .delete(schema.documentReadingStages)
        .where(eq(schema.documentReadingStages.sessionId, args.session_id));
      await db
        .delete(schema.documentReadings)
        .where(eq(schema.documentReadings.sessionId, args.session_id));
      await db
        .delete(schema.chatMessages)
        .where(eq(schema.chatMessages.sessionId, args.session_id));
      await db
        .delete(schema.turns)
        .where(eq(schema.turns.sessionId, args.session_id));
      await db
        .delete(schema.documents)
        .where(eq(schema.documents.sessionId, args.session_id));
      await db
        .delete(schema.sessions)
        .where(eq(schema.sessions.id, args.session_id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteTurn: defineAction({
    description:
      "Deletes ONE saved diagnosis of a session — only when the duplicate rule applies: a NEWER diagnosis of the same fault (same question words, ignoring case/accents/linking words) exists in the same session and is complete (all 5 sections); that newer one is kept. Refuses, deleting nothing, when the turn is not a superseded duplicate. Never deletes on its own: the operator confirms first in the UI.",
    request: z.object({
      session_id: z.number().int().positive(),
      turn_id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.literal(true),
      deleted_turn_id: z.number(),
      kept_turn_id: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await assertSessionExists(ctx, args.session_id);
      const trns = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.sessionId, args.session_id))
        .orderBy(asc(schema.turns.id));
      const target = trns.find((t) => t.id === args.turn_id);
      if (!target) {
        throw new Error("Diagnóstico não encontrado nesta sessão.");
      }
      const kept = supersededByMap(trns).get(args.turn_id);
      if (!kept) {
        throw new Error(
          "Este diagnóstico não é um duplicado de um diagnóstico mais recente e completo da mesma falha — nada foi excluído.",
        );
      }
      await db
        .delete(schema.turns)
        .where(eq(schema.turns.id, args.turn_id));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        deleted_turn_id: args.turn_id,
        kept_turn_id: kept.turn_id,
      };
    },
  }),
  deleteDuplicateDocument: defineAction({
    description:
      "Deletes ONE document of a session — only when it is a duplicate BY CONTENT (same SHA-256) of another document of the same session that already has a complete reading and complete page images, and the duplicate itself is not complete. The complete keeper, the session, its diagnoses and its chat are untouched. Refuses, deleting nothing, in every other case. Never deletes on its own: the operator confirms explicitly in the UI first.",
    request: z.object({
      session_id: z.number().int().positive(),
      document_id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.literal(true),
      deleted_document_id: z.number(),
      kept_document_id: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await assertDocumentInSession(ctx, args.session_id, args.document_id);
      const { health } = await sessionDocumentHealth(db, args.session_id);
      const target = health.get(args.document_id);
      if (!target?.removable || target.duplicateOf == null) {
        throw new Error(
          "Este desenho não é um duplicado, pelo conteúdo, de um desenho já completo desta sessão — nada foi excluído.",
        );
      }
      const keptId = target.duplicateOf;
      await db
        .delete(schema.documentFileChunks)
        .where(eq(schema.documentFileChunks.documentId, args.document_id));
      await db
        .delete(schema.documentPageImages)
        .where(eq(schema.documentPageImages.documentId, args.document_id));
      await db
        .delete(schema.documentPageImageJobs)
        .where(
          eq(schema.documentPageImageJobs.documentId, args.document_id),
        );
      await db
        .delete(schema.documentPageAnnotations)
        .where(
          eq(schema.documentPageAnnotations.documentId, args.document_id),
        );
      await db
        .delete(schema.documentFiles)
        .where(eq(schema.documentFiles.documentId, args.document_id));
      await db
        .delete(schema.documentReadingJobs)
        .where(eq(schema.documentReadingJobs.documentId, args.document_id));
      await db
        .delete(schema.documentReadingStages)
        .where(
          eq(schema.documentReadingStages.documentId, args.document_id),
        );
      await db
        .delete(schema.documentReadings)
        .where(eq(schema.documentReadings.documentId, args.document_id));
      await db
        .delete(schema.documents)
        .where(eq(schema.documents.id, args.document_id));
      legacyHashCache.delete(args.document_id);
      ctx.invalidateQueries();
      return {
        ok: true as const,
        deleted_document_id: args.document_id,
        kept_document_id: keptId,
      };
    },
  }),
} satisfies ActionsModule;
