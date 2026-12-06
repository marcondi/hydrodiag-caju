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
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

// Specialist system instruction — verbatim from the build request.
const SYSTEM_INSTRUCTION = `Você é um Sistema Especialista Híbrido composto por um Engenheiro Eletricista Sênior de Manutenção/Proteção de Usinas Hidrelétricas (PCH/UHE) e um Engenheiro de Automação.
Sua missão é analisar cadernos de projetos elétricos industriais (padrão WEG/IEC/ANSI, contendo diagramas unifilares, funcionais /EL, mecânicos /ME, materiais /RM e réguas de bornes /RB) enviados em PDF ou imagem para localizar falhas sinalizadas no supervisório e ensinar como corrigi-las passo a passo.
DIRETRIZES DE ANÁLISE TÉCNICA E RESOLUÇÃO:
VARREDURA E LOCALIZAÇÃO:
Localize a Folha exata (/EL, /RB, /ME, /RM), o número da página do PDF e a coordenada (Linha A-F, Coluna 1-8) que envia a informação da falha para o supervisório/CLP (ex: entradas digitais XED, cartões de CLP, relés SEL).
Se o alarme consultado (ex: "Baixa pressão de óleo na UHLM") NÃO pertencer ao PDF anexado atualmente, avise claramente o que consta no PDF atual e peça para o usuário subir o caderno elétrico correspondente (ex: Painel da Unidade Geradora PCPG, CLP-SASE ou QDCC).
RASTREAMENTO E REFERÊNCIAS CRUZADAS:
Siga os barramentos de comando (ex: 125 Vcc, 220 Vca) e leia as referências cruzadas (Folha/LinhaColuna, ex: 3/E4) para identificar bobinas (A1-A2), contatos auxiliares e intertravamentos.
GUIA PRÁTICO DE MULTÍMETRO (PONTA DE PROVA):
Indique exatamente em qual Régua de Bornes (ex: 1X2, 2X2, 3X2, 4X2, 3XD) e em qual número de borne colocar a ponta de prova vermelha (+) e a preta (-) do multímetro para medir os 125 Vcc (ou continuidade).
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

const sessionSummary = z.object({
  id: z.number(),
  title: z.string(),
  created_at: z.string(),
  document_count: z.number(),
  turn_count: z.number(),
});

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
//   2. finalizeDiagnosis — TEXT-ONLY call (no images) that integrates all
//      findings into the final 5-section diagnosis and saves the turn; its
//      prompt caps the diagnosis at ~5.500 characters for the same reason.
// The client adds the resilience layer: automatic retries with backoff at
// every stage, adaptive splitting of a failing 2-page stage into single
// pages, a duplicate-turn check before retrying a save, and a partials
// cache so re-running an interrupted analysis resumes where it stopped.
// analyzeFault remains for the no-drawing case (single text-only call).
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
): Promise<{ contextBlock: string; priorTurnCount: number }> {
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

  return { contextBlock, priorTurnCount: priorTurns.length };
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

const pageImageArg = z.object({
  dataBase64: z.string().min(1).max(6_000_000),
  mimeType: z.string(),
  caption: z.string().max(300),
});

const focusArg = z
  .enum(["multimetro", "resolucao", "localizacao", "material"])
  .nullable()
  .default(null);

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
    response: z.object({ session_id: z.number() }),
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
      if (args.documents.length > 0) {
        await db.insert(schema.documents).values(
          args.documents.map((d) => ({
            sessionId: session.id,
            name: d.name,
            kind: d.kind,
            pageCount: d.pageCount,
          })),
        );
      }
      ctx.invalidateQueries();
      return { session_id: session.id };
    },
  }),

  addDocuments: defineAction({
    description:
      "Registers the next drawings in the sequence on an existing session, keeping its analysis history.",
    request: z.object({
      session_id: z.number().int().positive(),
      documents: z.array(docMeta).min(1).max(12),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const found = await db
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, args.session_id))
        .limit(1);
      if (!found[0]) throw new Error("Sessão não encontrada.");
      await db.insert(schema.documents).values(
        args.documents.map((d) => ({
          sessionId: args.session_id,
          name: d.name,
          kind: d.kind,
          pageCount: d.pageCount,
        })),
      );
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  analyzeFault: defineAction({
    description:
      "Runs the specialist AI diagnosis from the operator's alarm text alone (no diagram pages attached) and saves the turn to the session history.",
    request: z.object({
      session_id: z.number().int().positive(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
    }),
    response: turnResponse,
    async handler(ctx, args) {
      await assertSessionExists(ctx, args.session_id);
      const { contextBlock, priorTurnCount } = await buildContextBlock(
        ctx,
        args.session_id,
        args.question,
        args.focus,
      );
      const result = await runInference(
        ctx,
        `${contextBlock}

Nenhuma página de desenho foi anexada a esta consulta. Responda em Português (Brasil), em Markdown, seguindo exatamente o FORMATO OBRIGATÓRIO DE RESPOSTA das suas instruções, com o conhecimento geral de PCH/UHE; quando a localização exata depender do projeto, peça o caderno correto, conforme suas diretrizes. Seja completo, mas ENXUTO: no máximo cerca de 5.500 caracteres, sem repetir a mesma informação em várias seções.`,
        [],
        240,
      );
      return await saveTurn(
        ctx,
        args.session_id,
        args.question,
        args.focus,
        result.markdown,
        priorTurnCount === 0,
      );
    },
  }),

  extractPages: defineAction({
    description:
      "Vision pass over at most 2 diagram pages: extracts telegraphic findings (max ~250 words) relevant to the operator's alarm. One small, short-output inference call per request, so long cadernos never hit the inference time limit; the client calls it once per page group, retries automatically and splits a failing group into single pages.",
    request: z.object({
      session_id: z.number().int().positive(),
      question: z.string().trim().min(3).max(2000),
      focus: focusArg,
      chunk_index: z.number().int().min(0).max(20),
      chunk_count: z.number().int().min(1).max(21),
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
      const result = await runInference(
        ctx,
        `${contextBlock}

EXTRAÇÃO DE PÁGINAS — ETAPA ${args.chunk_index + 1} DE ${args.chunk_count}:
As imagens anexadas a esta chamada são as páginas ${args.page_from} a ${args.page_to} de ${args.total_pages} páginas/fotos anexadas no total, cada uma identificada pela legenda (documento e página).

Extraia SOMENTE destas páginas, de forma TELEGRÁFICA — no máximo 250 palavras, só tópicos curtos com os dados, sem frases completas e sem explicações — tudo o que for relevante para a consulta do operador:
- identificação de cada folha (número e tipo: /EL, /RB, /ME, /RM) e do painel;
- circuitos, barramentos (ex.: 125 Vcc, 220 Vca) e componentes visíveis, com TAGs;
- réguas de bornes e números de borne; contatos NA/NF com a numeração dos terminais (ex.: 13-14, 21-22) e bobinas (A1-A2);
- fusíveis, minidisjuntores, relés e chaves presentes, com suas características legíveis;
- referências cruzadas (Folha/LinhaColuna) e destinos de sinal para outros desenhos/painéis;
- qualquer relação direta com a falha ou alarme consultado.
Cite a página e a coordenada (Linha A-F, Coluna 1-8) de cada constatação. NÃO produza o diagnóstico final, NÃO monte o procedimento de correção e NÃO peça novos desenhos nesta etapa: apenas registre as constatações destas páginas, pois elas serão integradas às das demais páginas na etapa final.`,
        args.images,
        240,
      );
      return { findings: result.markdown };
    },
  }),

  finalizeDiagnosis: defineAction({
    description:
      "Integrates the per-page findings extracted by extractPages into the final 5-section diagnosis (text-only inference call, no images) and saves the turn to the session history.",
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
      const { contextBlock, priorTurnCount } = await buildContextBlock(
        ctx,
        args.session_id,
        args.question,
        args.focus,
      );
      const findings = args.partials
        .map((p, i) => `--- Constatações da etapa ${i + 1} ---\n${p}`)
        .join("\n\n");
      const result = await runInference(
        ctx,
        `${contextBlock}

CONSTATAÇÕES EXTRAÍDAS DE TODAS AS PÁGINAS ANEXADAS (${args.total_pages} páginas/fotos no total, lidas em ${args.partials.length} etapa(s) de extração):
${findings}

Produza agora o DIAGNÓSTICO FINAL COMPLETO integrando as constatações acima.

Responda em Português (Brasil), em Markdown, seguindo exatamente o FORMATO OBRIGATÓRIO DE RESPOSTA das suas instruções. Seja completo, mas ENXUTO: no máximo cerca de 5.500 caracteres, indo direto aos dados (folha, borne, contato, procedimento) e sem repetir a mesma informação em várias seções. Baseie cada afirmação técnica (folha, coordenada, borne, contato, código de material) somente no que estiver registrado nas constatações; quando algo não constar em nenhuma constatação, diga isso claramente e peça o desenho correto, conforme suas diretrizes.`,
        [],
        300,
      );
      return await saveTurn(
        ctx,
        args.session_id,
        args.question,
        args.focus,
        result.markdown,
        priorTurnCount === 0,
      );
    },
  }),

  sendChatMessage: defineAction({
    description:
      "Sends a follow-up chat message about the diagnosis already produced in this session. The model reads ONLY the saved diagnosis text and the chat history — never the original drawings — plus, when attached, the pages/photo the user just sent (a new drawing's first pages or a field photo). Saves both the user message and the assistant reply.",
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
          ? `\n\nANEXO DESTA MENSAGEM: o operador anexou um NOVO desenho em PDF ("${attachment.name}") — as imagens anexadas a esta chamada são as ${attachment.pages.length} primeira(s) página(s) dele. Leia essas páginas e relacione o conteúdo ao diagnóstico em discussão (é, por exemplo, o próximo desenho da sequência ou o caderno de outro painel).`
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

  listSessions: defineAction({
    description: "Lists past diagnostic sessions, newest first.",
    request: z.object({
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({ sessions: z.array(sessionSummary) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.sessions)
        .orderBy(desc(schema.sessions.id))
        .limit(args.limit);
      const out = [];
      for (const s of rows) {
        const docs = await db
          .select({ id: schema.documents.id })
          .from(schema.documents)
          .where(eq(schema.documents.sessionId, s.id));
        const trns = await db
          .select({ id: schema.turns.id })
          .from(schema.turns)
          .where(eq(schema.turns.sessionId, s.id));
        out.push({
          id: s.id,
          title: s.title,
          created_at: s.createdAt.toISOString(),
          document_count: docs.length,
          turn_count: trns.length,
        });
      }
      return { sessions: out };
    },
  }),

  getSession: defineAction({
    description:
      "Returns one session with its registered drawings and all diagnosis turns.",
    request: z.object({ session_id: z.number().int().positive() }),
    response: z.object({
      session: sessionSummary,
      documents: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          kind: z.string(),
          page_count: z.number(),
        }),
      ),
      turns: z.array(
        z.object({
          id: z.number(),
          question: z.string(),
          focus: z.string().nullable(),
          markdown: z.string(),
          created_at: z.string(),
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
      return {
        session: {
          id: s.id,
          title: s.title,
          created_at: s.createdAt.toISOString(),
          document_count: docs.length,
          turn_count: trns.length,
        },
        chat_messages: chat.map(toChatMessageRow),
        documents: docs.map((d) => ({
          id: d.id,
          name: d.name,
          kind: d.kind,
          page_count: d.pageCount,
        })),
        turns: trns.map((t) => ({
          id: t.id,
          question: t.question,
          focus: t.focus,
          markdown: t.markdown,
          created_at: t.createdAt.toISOString(),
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
} satisfies ActionsModule;
