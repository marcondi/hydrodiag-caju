import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import gsap from "gsap";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
Activity,
AlertTriangle,
BookOpen,
Camera,
CheckCircle2,
Download,
FileDown,
FilePlus2,
FileText,
Gauge,
HardHat,
History,
Image as ImageIcon,
ImagePlus,
Loader2,
MapPin,
MessagesSquare,
PackageSearch,
Paperclip,
Plus,
RotateCcw,
ScanSearch,
Search,
Send,
Trash2,
UploadCloud,
WifiOff,
Wrench,
X,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import onboardingBlueprint from "./assets/onboarding-blueprint.png";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
describeFileError,
isSupportedFile,
processFile,
type ProcessedFile,
} from "./pdf";
import {
buildFlCandidates,
buildFlMap,
extractFolhaCitations,
buildStandaloneFolhaHtml,
isBlobDocument,
linkifyPageRefs,
parseFolhaHash,
parseFolhaAmbiguousHref,
parseFolhaHref,
stashFolha,
type FolhaDoc,
type FolhaLinkContext,
} from "./folha";
import { FolhaViewer } from "./FolhaViewer";
import {
  isNonBlockingDuplicate,
  shouldShowReadingBackgroundNote,
} from "./docHealth";
import {
  BackgroundReadingError,
  friendlyAnalyzeError,
  friendlyChatAttachError,
  friendlyChatError,
  isTransportError,
  isUnconfirmedResultError,
} from "./errors";
import {
  CHAT_ATTACHMENT_PAGE_LIMIT,
  defaultChatPages,
  describeChatPdfPages,
  formatChatPages,
  parseChatPageSelection,
  toggleChatPage,
} from "./chatPages";
import {
  buildDiagnosisExportText,
  buildDiagnosisPdf,
  diagnosisExportFilename,
  type DiagnosisExportInput,
  type ExportFolhaImage,
  type ExportMarkedPage,
} from "./exportDiagnosis";
import {
  clearOfflineCopy,
  loadOfflineCopy,
  OfflineFolhaSaveQueue,
  saveOfflineDiagnosis,
  saveOfflineFolha,
  type OfflineCopy,
} from "./offline";
import {
  findReportMarks,
  hastStartLine,
  normalizeDiagnosisMarkdown,
} from "./report";
import {
  animatePanZoom,
  clampPanZoom,
  panZoomAtFit,
  PAN_ZOOM_FIT,
  wheelZoomFactor,
  zoomPanZoomAt,
  type PanZoom,
  type PanZoomLimits,
} from "./panzoom";
import {
  loadViewerTuning,
  saveViewerTuning,
  tuningIsDefault,
  VIEWER_TUNING_DEFAULTS,
  type ViewerTuning,
} from "./viewerTuning";
import {
  AnnotationSaveQueue,
  DEFAULT_ANNOT_COLOR,
  annotStrokeWidth,
  annotTextFontSize,
  clampShapeDelta,
  clampTextTopLeft,
  createSelectionOverlay,
  createSvgShape,
  exportAnnotatedPng,
  renderAnnotatedJpegBase64,
  pushUndoSnapshot,
  sanitizeAnnotShapes,
  resizedShape,
  shapeHandleAt,
  shapeIndexAt,
  shapeIsMeaningful,
  syncAnnotationPageState,
  textShapeIndexAt,
  type AnnotShape,
  type AnnotTool,
  type ShapeHandleId,
} from "./annotations";

const FIELDS = actionFields<typeof Actions>();

type FocusKey = "multimetro" | "resolucao" | "localizacao" | "material";

type LiveTurn = ApiResponse<typeof api, "getSession">["turns"][number];
type ChatMessage = ApiResponse<
  typeof api,
  "listChatMessages"
>["messages"][number];

// Chat attachments: a field photo is a single page; a newly attached
// drawing (PDF) contributes at most CHAT_ATTACHMENT_PAGE_LIMIT pages
// CHOSEN by the operator before sending (rodada 3, item 8 — the old
// behaviour silently took the first four). The chat stays fast
// because it works from the saved diagnosis text, not a full
// re-read of the caderno.

const CHAT_SUGGESTIONS = [
  "Qual o valor esperado nesse borne?",
  "E se a medição der zero, qual o próximo passo?",
  "Pode detalhar o passo a passo da correção?",
];
type SessionSummary = ApiResponse<
  typeof api,
  "listSessions"
>["sessions"][number];

// A drawing attached in this browser session, plus its server identity and
// its saved one-time reading (inventory findings blocks) once it has been
// read. readingBlocks != null means: never read this drawing again — every
// later question reuses the saved reading. serverFile means the file's
// bytes were uploaded to the server, so its conversion+reading can run in
// the BACKGROUND (server-side) after the operator leaves the page.
type SessionFile = ProcessedFile & {
  uid: number;
  serverId: number | null;
  readingBlocks: string[] | null;
  serverFile: boolean;
};

// A drawing of a session resumed from the history: its page images are not
// in this browser anymore, but its saved reading (when one exists) lets new
// questions be answered without attaching the file again.
type ResumedDoc = {
  uid: number;
  serverId: number;
  name: string;
  kind: "pdf" | "image";
  pageCount: number;
  readingBlocks: string[] | null;
  // True when the server still holds this drawing's file bytes, so an
  // unfinished reading can continue in the background without the file
  // being attached again.
  serverFile: boolean;
  // Pages already covered by server-saved stages of an INCOMPLETE reading
  // (0 when there are none). The stage findings themselves live in
  // serverStagesRef; if the operator re-attaches this same file, they are
  // transferred to the new document and the reading resumes from them.
  stagesRead: number;
};

// Per-document background state as reported by getReadingJobs: file bytes
// on the server, saved reading, job status, pages already read and pages
// with a durable stored image (the folha viewer's source).
type ReadingJobInfo = ApiResponse<
  typeof api,
  "getReadingJobs"
>["documents"][number];

let uidCounter = 0;
function nextUid(): number {
  uidCounter += 1;
  return uidCounter;
}

// Background-pipeline upload: the file's bytes go to the server in base64
// slices cut on 3-byte boundaries (393216 bytes → 524288 base64 chars,
// under the action's limit), so concatenating the slices in chunk order
// reproduces the file's base64 exactly. Only with the bytes on the server
// can the conversion (pdftoppm/gm) and the reading continue there after
// the operator leaves the page.
const UPLOAD_CHUNK_BYTES = 393216;

function sliceToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

async function uploadFileToServer(
  sid: number,
  documentId: number,
  file: File,
  onProgress: (done: number, total: number) => void,
): Promise<number | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const totalChunks = Math.max(
    1,
    Math.ceil(bytes.length / UPLOAD_CHUNK_BYTES),
  );
  for (let i = 0; i < totalChunks; i++) {
    await api.uploadDocumentFileChunk({
      session_id: sid,
      document_id: documentId,
      chunk_index: i,
      data_base64: sliceToBase64(
        bytes.subarray(i * UPLOAD_CHUNK_BYTES, (i + 1) * UPLOAD_CHUNK_BYTES),
      ),
    });
    onProgress(i + 1, totalChunks);
  }
  const done = await api.completeDocumentFileUpload({
    session_id: sid,
    document_id: documentId,
    total_chunks: totalChunks,
    byte_size: bytes.length,
  });
  // Non-null when the content is identical to an already-complete
  // caderno: the server reused its reading + images, no re-reading.
  return done.reused_from_document_id;
}

// The fixed "question" sent with the one-time inventory reading of a
// document: the extraction is deliberately NOT about a specific alarm, so
// the saved reading can serve every later question of the session.
const INVENTORY_QUESTION =
  "Inventário técnico completo do caderno (leitura única do desenho, reutilizada em todas as consultas desta sessão)";

// Full-caderno coverage (operator requirement, 2026-12-07): EVERY page of
// every attached drawing is read before the diagnosis — the old 20-page
// ceiling (on top of a 12-page-per-PDF render cap) produced an imprecise
// diagnosis on a 100-page caderno. pdf.ts caps each PDF at 200 rendered
// pages; there is no per-analysis page ceiling anymore.
//
// READ-ONCE (operator fix, 2026-12-07): a drawing is read exactly ONCE.
// Upload only CONVERTS the file into page images (no reading happens
// there). The first question that needs a drawing runs the staged reading
// in INVENTORY mode — one extractPages call per group of at most 2 pages,
// telegraphic complete inventory; large cadernos have their chunk findings
// consolidated in batches (integrateFindings) so the final text-only call
// (finalizeDiagnosis, at most 12 findings blocks) stays small — and the
// resulting blocks are SAVED on the server (saveDocumentReading). Every
// later question or quick-action focus, and every reopening of the session
// from the history, reuses the saved reading: no page image is sent again.
// Every stage is retried automatically with backoff; a 2-page stage that
// keeps failing is split into single pages; and the findings of completed
// stages are cached per document, so if a first reading is interrupted,
// tapping "Diagnosticar falha" again RESUMES it at the first unfinished
// stage instead of starting over.
//
// STAGE PERSISTENCE + PARALLELISM (fix for "aparentemente está do mesmo
// jeito", 2026-12-07): the in-memory resume above was not enough in
// practice — the 50 stages ran strictly sequentially, the reading never
// finished within the operator's patience, and closing/reopening the app
// wiped the in-memory cache, so every attempt visibly restarted at stage
// 1 and no reading was ever saved (document_readings stayed empty). Now
// (1) up to READ_CONCURRENCY stages run at the same time, and (2) each
// completed stage is ALSO saved on the server (saveReadingStage) the
// moment it finishes; every run seeds its cache from the server's saved
// stages (getDocumentReadings), so an interrupted reading resumes at the
// first unread stage even after a reload, in a resumed session, or when
// the same file is re-attached to a continued session.
//
// BACKGROUND CONVERSION + READING (operator request, 2026-12-07 — "deixe
// tanto a conversão quanto a leitura [em segundo plano]"): even with
// stages persisted, the work above was still DRIVEN by this page — the
// browser rasterized the PDF and orchestrated every stage, so leaving
// the page stopped both the conversion and the reading. Now attaching a
// file ALSO uploads its bytes to the server (uploadFileToServer) and
// starts a server-side job (startDocumentReading): the server converts
// pages itself (pdftoppm/GraphicsMagick via privileged handlers) and
// runs the same staged inventory reading (processReadingJobs), driven by
// a background agent task. The operator can attach a caderno, leave, and
// come back to a finished reading; the panel follows the job state
// (getReadingJobs) live. runAnalysis prefers this path for any drawing
// whose bytes are on the server (waitForBackgroundReading) and keeps the
// in-page flow above as the fallback for drawings without server bytes.
const PAGES_PER_CALL = 2;
// Findings blocks per integrateFindings batch, and the finalizeDiagnosis
// ceiling that decides when batching kicks in.
const FINDINGS_PER_BATCH = 10;
const MAX_FINAL_BLOCKS = 12;
const STAGE_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [2000, 5000];
// How many independent stages run AT THE SAME TIME. The stages of a
// reading are independent inference calls; running them strictly one
// after another made a 100-page caderno's one-time reading take so long
// in production that it never finished (and, with progress kept only in
// browser memory, every new attempt restarted at stage 1 — the operator's
// "está do mesmo jeito"). Four concurrent page stages (and three
// concurrent consolidation batches) cut the wall-clock time to about a
// quarter while each individual call stays exactly as small as before.
const READ_CONCURRENCY = 4;
const INTEGRATE_CONCURRENCY = 3;

// Runs `worker` over `items` with at most `limit` in flight at once.
// Results are collected by the workers themselves (via closure); the
// first worker error aborts the pool.
async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  async function lane(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      await worker(item, index);
    }
  }
  const lanes: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    lanes.push(lane());
  }
  await Promise.all(lanes);
}

const FOCUS_OPTIONS: {
  key: FocusKey;
  label: string;
  icon: typeof Gauge;
}[] = [
  { key: "multimetro", label: "Onde medir com o multímetro?", icon: Gauge },
  { key: "resolucao", label: "Como resolver e corrigir a falha?", icon: Wrench },
  { key: "localizacao", label: "Localização física (/ME)", icon: MapPin },
  {
    key: "material",
    label: "Código da peça na Lista de Materiais (/RM)",
    icon: PackageSearch,
  },
];

const FOCUS_LABELS: Record<string, string> = {
  multimetro: "Foco: multímetro",
  resolucao: "Foco: correção da falha",
  localizacao: "Foco: localização física (/ME)",
  material: "Foco: código da peça (/RM)",
};

const EXAMPLES = [
  "Está sinalizando no supervisório baixa pressão de óleo na UHLM",
  "Falta de tensão 125Vcc no CSG2",
  "Fusível queimado na folha 4",
];

function formatDateTime(iso: string): string {
  // Data corrompida nunca quebra a tela (RangeError do Intl):
  // a cópia offline já valida na leitura, isto é a segunda trava.
  if (!Number.isFinite(Date.parse(iso))) return "data não registrada";
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

// "09/12, 07:26" — dia/mês + hora, na hora local de quem vê.
function formatDayTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Melhoria 14 da auditoria: sessões com títulos quase idênticos no
// Histórico. O mesmo alarme consultado em dias/horas diferentes gera
// sessões cujos títulos diferem só por caixa, acento ou uma palavra de
// ligação — "Nível baixo poço de drenagem" × "nivel baixo poço
// drenagem" — e o operador não sabe qual é qual sem abrir uma por uma.
// A chave de comparação espelha a regra de duplicidade do servidor
// (faultKey em server/src/actions.ts): ignora caixa, acentos,
// pontuação e palavras de ligação, e compara o conjunto de palavras.
const TITLE_LINK_WORDS = new Set([
  "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas",
  "o", "a", "os", "as", "e", "um", "uma", "para", "com", "sem",
  "por", "pelo", "pela", "ao", "aos",
]);

function sessionTitleKey(title: string): string {
  const words = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !TITLE_LINK_WORDS.has(w));
  return [...new Set(words)].sort().join(" ");
}

// O sufixo de desambiguação de uma sessão: "09/12, 07:26" (dia e hora
// da criação) quando OUTRA sessão da lista tem título quase idêntico;
// "" quando o título já se distingue sozinho.
function titleSuffixFor(
  s: { id: number; title: string; created_at: string },
  all: readonly { id: number; title: string }[] | undefined,
): string {
  if (!all) return "";
  const key = sessionTitleKey(s.title);
  const clash = all.some(
    (o) => o.id !== s.id && sessionTitleKey(o.title) === key,
  );
  return clash ? formatDayTime(s.created_at) : "";
}

// Builds the page/folha link context of a session's diagnoses: its
// documents plus the FL → PDF-page map resolved from the saved readings
// and from the diagnoses' own combined citations (see folha.ts).
function makeLinkCtx(
  sessionId: number,
  documentsIn: FolhaDoc[],
  readings: { document_id: number; blocks: string[] }[],
  texts: string[],
): FolhaLinkContext | null {
  // Mesmo documento listado duas vezes (anexado + retomado) não é
  // ambiguidade; duplicado não-bloqueante é filtrado por quem chama
  // (o caderno completo idêntico representa os dois — apontar para a
  // cópia sem imagens seria folha que não abre).
  const documents = [
    ...new Map(documentsIn.map((d) => [d.id, d])).values(),
  ];
  if (documents.length === 0) return null;
  return {
    sessionId,
    documents,
    flMap: buildFlMap(documents, readings, texts),
    flCandidates: buildFlCandidates(documents, readings, texts),
  };
}

// Citação ambígua (rodada 2, item 6): a folha/página citada existe em
// mais de um caderno da sessão. O texto não vira link para um destino
// chutado — vira este botão âmbar; ao toque, as opções reais
// (caderno + página, + FL quando citada) aparecem inline e o
// operador confirma visualmente o destino antes de abrir.
function AmbiguousCitation(props: {
  label: ReactNode;
  candidates: { docId: number; page: number; docName: string }[];
  fl: number | null;
  onChoose: (docId: number, page: number) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="folha-ambiguous-btn"
        aria-expanded={open}
        aria-label="Citação ambígua: esta folha ou página existe em mais de um caderno. Toque para escolher o caderno."
        title="Citação ambígua: existe em mais de um caderno desta sessão — toque para escolher o destino"
        onClick={() => setOpen((v) => !v)}
      >
        {props.label}
      </button>
      {open ? (
        <span className="folha-ambiguous-choices" role="group" aria-label="Escolher o caderno desta citação">
          {props.candidates.map((c) => (
            <button
              key={`${c.docId}:${c.page}`}
              type="button"
              className="folha-ambiguous-choice"
              onClick={() => {
                setOpen(false);
                props.onChoose(c.docId, c.page);
              }}
            >
              {c.docName} · pág. {c.page}
              {props.fl != null ? ` · FL${props.fl}` : ""}
            </button>
          ))}
          <button
            type="button"
            className="folha-ambiguous-choice"
            onClick={() => setOpen(false)}
          >
            Cancelar
          </button>
        </span>
      ) : null}
    </>
  );
}

function TurnView({
  turn,
  linkCtx,
  onOpenFolha,
  onOpenFolhaStandalone,
  onOpenFolhaInTab,
  onDeleteDuplicate,
  deletingDuplicate,
  onExport,
}: {
  turn: LiveTurn;
  linkCtx?: FolhaLinkContext | null;
  onOpenFolha?: (docId: number, page: number) => void;
  onOpenFolhaStandalone?: (
    sessionId: number,
    docId: number,
    page: number,
  ) => void;
  onOpenFolhaInTab?: (
    sessionId: number,
    docId: number,
    page: number,
  ) => void;
  // Duplicate rule (2026-12-09): when getSession marked this turn as
  // superseded by a newer complete diagnosis of the same fault, the
  // parent hands over this callback and the card offers the deletion —
  // always behind an inline confirmation, never automatic.
  onDeleteDuplicate?: (turnId: number) => void;
  deletingDuplicate?: boolean;
  // Export (rodada 3, item 7): read-only download of this diagnosis
  // as texto/PDF, with citations and marked folhas. Resolves with
  // the generated filename; rejects with an operator message.
  onExport?: (turn: LiveTurn, format: "txt" | "pdf") => Promise<string>;
}) {
  const [confirmingDup, setConfirmingDup] = useState(false);
  const [exporting, setExporting] = useState<"txt" | "pdf" | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  async function runExport(format: "txt" | "pdf") {
    if (!onExport || exporting) return;
    setExporting(format);
    setExportNote(null);
    setExportError(null);
    try {
      const filename = await onExport(turn, format);
      setExportNote(
        `Arquivo gerado: ${filename}. Confira na pasta de downloads do aparelho.`,
      );
    } catch (e) {
      setExportError(
        e instanceof Error && /[áàâãéêíóôõúç]/i.test(e.message)
          ? e.message
          : "Não foi possível gerar a exportação agora. O diagnóstico salvo não foi alterado; tente de novo.",
      );
    } finally {
      setExporting(null);
    }
  }
  // Page/folha citations ("FL47/EL, p.49", "página 49", "folha 47"…)
  // become links to the folha viewer. The parse runs at display time
  // over the saved Markdown, so diagnoses saved before this feature —
  // in the live list and in the history alike — get links too, with no
  // regeneration and no re-reading of the caderno.
  //
  // Display-time report normalization (2026-12-08): the saved Markdown
  // usually carries the five sections as plain/bold lines, not headings,
  // so normalizeDiagnosisMarkdown first rewrites each section title to
  // a real `## SEC 0N` heading (emoji dropped) and findReportMarks then
  // locates the section-1 coverage line and verdict paragraph by line,
  // so the `p` renderer below can plate them directly. Saved data is
  // never rewritten; linkify runs after normalization and preserves
  // line numbers.
  const markdown = linkCtx
    ? linkifyPageRefs(normalizeDiagnosisMarkdown(turn.markdown), linkCtx)
    : normalizeDiagnosisMarkdown(turn.markdown);
  const marks = findReportMarks(markdown);
  return (
    <article className="anim-rise rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
      <div className="section-tick rounded-t-[var(--radius)] border-b border-[var(--border)] bg-[var(--surface-alt)] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-[var(--dim)]">
            {formatDateTime(turn.created_at)}
          </span>
          {turn.focus && FOCUS_LABELS[turn.focus] ? (
            <span className="rounded-[var(--radius-sm)] border border-[var(--accent-dim)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">
              {FOCUS_LABELS[turn.focus]}
            </span>
          ) : null}
          {turn.pre_label_standard ? (
            <span
              className="rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--warn)]"
              title="Este diagnóstico foi salvo antes da regra de certeza × hipótese: as afirmações dele não trazem os rótulos [CONFIRMADO NO DESENHO] / [HIPÓTESE — VERIFICAR EM CAMPO]. O texto original foi mantido, sem reescrita."
            >
              anterior ao padrão de certeza × hipótese
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-sm font-semibold text-white">
          “{turn.question}”
        </p>
        {onExport ? (
          <div className="mt-2.5">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void runExport("txt")}
                disabled={exporting != null}
                aria-label="Exportar este diagnóstico em texto"
                className="flex min-h-11 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-60"
              >
                {exporting === "txt" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <Download className="h-4 w-4" aria-hidden />
                )}
                Exportar texto
              </button>
              <button
                type="button"
                onClick={() => void runExport("pdf")}
                disabled={exporting != null}
                aria-label="Exportar este diagnóstico em PDF com as folhas citadas e marcadas"
                className="flex min-h-11 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-60"
              >
                {exporting === "pdf" ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <FileDown className="h-4 w-4" aria-hidden />
                )}
                Exportar PDF
              </button>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              O arquivo traz data, sessão, desenhos, citações de página e
              folhas marcadas; o PDF inclui as imagens dessas folhas, com
              as marcações desenhadas. Exportar não altera nada do que
              está salvo.
            </p>
            {exporting ? (
              <p className="mt-1 font-mono text-xs text-[var(--accent)]">
                Preparando exportação…
              </p>
            ) : null}
            {exportNote ? (
              <p className="mt-1 text-xs font-semibold text-[var(--ok)]">
                {exportNote}
              </p>
            ) : null}
            {exportError ? (
              <p className="mt-1 text-xs font-semibold text-[var(--fault)]">
                {exportError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      {turn.superseded_by && onDeleteDuplicate ? (
        <div className="border-b border-[var(--warn-dim)] bg-[var(--warn-soft)] px-4 py-3">
          {confirmingDup ? (
            <>
              <p className="text-sm font-semibold text-white">
                Excluir o diagnóstico de{" "}
                {formatDateTime(turn.created_at)}?
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                Ele é um duplicado desta mesma falha. O diagnóstico mais
                recente, de{" "}
                {formatDateTime(turn.superseded_by.created_at)}, continua
                salvo. Não dá para desfazer.
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onDeleteDuplicate(turn.id)}
                  disabled={deletingDuplicate}
                  className="rounded-[var(--radius-sm)] border border-[var(--fault)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-bold text-[var(--fault)] hover:bg-[var(--fault)] hover:text-white disabled:opacity-60"
                >
                  {deletingDuplicate
                    ? "Excluindo…"
                    : "Excluir diagnóstico"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDup(false)}
                  className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                >
                  Cancelar
                </button>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2.5">
              <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--warn)]">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0"
                  aria-hidden
                />
                <span>
                  <strong>Diagnóstico duplicado.</strong> Esta mesma falha
                  já tem um diagnóstico mais recente e completo, de{" "}
                  {formatDateTime(turn.superseded_by.created_at)}. Pela
                  regra de duplicados, este antigo pode ser excluído — o
                  mais recente fica.
                </span>
              </p>
              <button
                type="button"
                onClick={() => setConfirmingDup(true)}
                className="flex items-center gap-1.5 self-start rounded-[var(--radius-sm)] border border-[var(--warn-dim)] px-3 py-1.5 text-sm font-semibold text-[var(--warn)] hover:border-[var(--warn)]"
              >
                <Trash2 className="h-4 w-4" aria-hidden />
                Excluir este diagnóstico
              </button>
            </div>
          )}
        </div>
      ) : null}
      <div className="md-report diag-report px-4 py-4 sm:px-5">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            // The verdict plate and the coverage dial are assigned by
            // line (see findReportMarks), never by sibling position:
            // the saved Markdown's paragraph order varies, so a CSS
            // `h2 + p + p` selector styled the wrong paragraph — or
            // nothing at all — and the verdict rendered as plain text.
            p: ({ node, ...props }: ComponentPropsWithoutRef<"p"> & {
              node?: unknown;
            }) => {
              const line = hastStartLine(node);
              if (line !== undefined && marks.verdict.has(line)) {
                return <p className="diag-verdict" {...props} />;
              }
              if (line !== undefined && marks.coverage.has(line)) {
                return <p className="diag-coverage" {...props} />;
              }
              return <p {...props} />;
            },
            a: ({
              href,
              children,
            }: ComponentPropsWithoutRef<"a">) => {
              const ambiguous = href
                ? parseFolhaAmbiguousHref(href)
                : null;
              if (ambiguous && linkCtx) {
                return (
                  <AmbiguousCitation
                    label={children}
                    fl={ambiguous.fl}
                    candidates={ambiguous.candidates.map((c) => ({
                      ...c,
                      docName:
                        linkCtx.documents.find((d) => d.id === c.docId)
                          ?.name ?? `desenho ${c.docId}`,
                    }))}
                    onChoose={(docId, page) => {
                      try {
                        onOpenFolha?.(docId, page);
                      } catch {
                        // Stash is best-effort; the open must not fail.
                      }
                      onOpenFolhaInTab?.(linkCtx.sessionId, docId, page);
                    }}
                  />
                );
              }
              const target = href ? parseFolhaHref(href) : null;
              if (target && onOpenFolha && linkCtx) {
                // A folha link opens the viewer INSIDE this tab —
                // ALWAYS, on every device and in every document mode.
                // History of this path: the link used to be an <a
                // target="_blank"> to the viewer route; in the Muse
                // app shell ANY new-tab navigation is turned into a
                // file download named "blob_<uuid>", which Android
                // shows as a black preview screen — "Não é possível
                // visualizar este tipo de arquivo" (operator reports
                // 2026-12-08 and again 2026-12-09 13:57, on v45). The
                // v34 fix rendered a button only when
                // isBlobDocument() detected a blob: document, but on
                // the operator's phone that detection does not fire,
                // so the anchor path kept producing the blob:
                // download. Detection is therefore GONE from this
                // path: the citation is ALWAYS a <button> — no href
                // at all, so no tap, click, long-press or keyboard
                // activation can ever navigate anywhere — and a plain
                // activation opens the folha in this same tab via
                // React state only (handleOpenFolhaInTab: no hash
                // assignment, no URL change of any kind). The
                // viewer's "Voltar ao diagnóstico" button returns to
                // the diagnosis. Only a deliberate new-tab gesture
                // (Ctrl/Cmd/Shift+click, middle-click) in a real
                // http(s) document still routes to the standalone
                // tab (handleOpenFolhaStandalone); in blob: mode
                // even that gesture stays in-tab.
                const activate = (e: ReactMouseEvent) => {
                  e.preventDefault();
                  try {
                    onOpenFolha(target.docId, target.page);
                  } catch {
                    // Stash is best-effort; the open must not fail.
                  }
                  const newTabGesture =
                    e.ctrlKey ||
                    e.metaKey ||
                    e.shiftKey ||
                    e.button === 1;
                  if (
                    newTabGesture &&
                    onOpenFolhaStandalone &&
                    !isBlobDocument()
                  ) {
                    try {
                      onOpenFolhaStandalone(
                        linkCtx.sessionId,
                        target.docId,
                        target.page,
                      );
                      return;
                    } catch {
                      // Fall through to the in-tab route.
                    }
                  }
                  if (onOpenFolhaInTab) {
                    onOpenFolhaInTab(
                      linkCtx.sessionId,
                      target.docId,
                      target.page,
                    );
                  }
                };
                return (
                  <button
                    type="button"
                    className="folha-link-btn"
                    title={`Abrir ${linkCtx.documents.find((d) => d.id === target.docId)?.name ?? "esta folha do caderno"}, página ${target.page}${target.fl != null ? ` (FL${target.fl})` : ""}`}
                    onClick={activate}
                    onAuxClick={(e) => {
                      if (e.button === 1) activate(e);
                    }}
                  >
                    {children}
                  </button>
                );
              }
              return (
                <a href={href} target="_blank" rel="noreferrer">
                  {children}
                </a>
              );
            },
          }}
        >
          {markdown}
        </ReactMarkdown>
      </div>
    </article>
  );
}

function formatTime(iso: string): string {
  if (!Number.isFinite(Date.parse(iso))) return "—";
  return new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

function ChatMessageView({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`anim-pop max-w-[88%] rounded-[var(--radius-sm)] border px-3.5 py-2.5 sm:max-w-[80%] ${
          isUser
            ? "border-[var(--accent-dim)] bg-[var(--accent-soft)]"
            : "border-[var(--border)] bg-[var(--surface-alt)]"
        }`}
      >
        <p className="text-xs font-semibold text-[var(--dim)]">
          {isUser ? "Você" : "Especialista"} · {formatTime(message.created_at)}
        </p>
        {message.attachment_name ? (
          <p className="mt-1.5 flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-2 py-1 font-mono text-xs text-[var(--accent)]">
            <Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="truncate">{message.attachment_name}</span>
          </p>
        ) : null}
        {isUser ? (
          <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--text)]">
            {message.content}
          </p>
        ) : (
          <div className="md-report mt-1 text-sm">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {normalizeDiagnosisMarkdown(message.content)}
            </ReactMarkdown>
          </div>
        )}
      </div>
    </div>
  );
}

// Follow-up chat about the diagnosis already produced in the session. The
// server answers from the saved diagnosis text + chat history only — the
// original drawings are never re-read — so replies stay fast and on-topic.
// The attach button offers a file/photo picker and a camera capture
// (capture="environment" opens the phone's rear camera in the field).
function ChatPanel({ sessionId }: { sessionId: number }) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [attachment, setAttachment] = useState<ProcessedFile | null>(null);
  // Rodada 3, item 8: WHICH pages of an attached PDF will be read is
  // the operator's choice, made before sending (thumbnails + page
  // field), within the visible limit. Default: the first pages, as
  // before — but now shown and changeable, never silent.
  const [selectedPages, setSelectedPages] = useState<number[]>([]);
  const [pageField, setPageField] = useState("");
  const [pageError, setPageError] = useState<string | null>(null);
  const [processingAttach, setProcessingAttach] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [pending, setPending] = useState<{
    content: string;
    attachmentName: string | null;
  } | null>(null);

  const messagesQuery = useQuery({
    queryKey: ["listChatMessages", sessionId],
    queryFn: () => api.listChatMessages({ session_id: sessionId }),
  });
  const messages = messagesQuery.data?.messages ?? [];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending]);

  const sendMut = useMutation({
    mutationFn: async (args: {
      session_id: number;
      message: string;
      attachment: {
        name: string;
        kind: "pdf" | "image";
        pages: { dataBase64: string; mimeType: string; caption: string }[];
      } | null;
    }) => await api.sendChatMessage(args),
    onSuccess: () => {
      setInput("");
      setAttachment(null);
      setSelectedPages([]);
      setPageField("");
      setPageError(null);
      queryClient.invalidateQueries({
        queryKey: ["listChatMessages", sessionId],
      });
      queryClient.invalidateQueries({ queryKey: ["getSession", sessionId] });
    },
    onError: (error) => {
      // Rodada 3, item 8: chat errors in clear Portuguese, same
      // standard as the diagnosis flow — raw transport text never
      // reaches the screen, and input + attachment stay put.
      setInputError(friendlyChatError(error));
    },
    onSettled: () => setPending(null),
  });

  async function handleAttachFile(file: File | null) {
    setAttachMenuOpen(false);
    if (!file) return;
    setAttachError(null);
    if (!isSupportedFile(file)) {
      setAttachError(`“${file.name}” não é suportado. Envie PDF, JPG ou PNG.`);
      return;
    }
    setProcessingAttach(true);
    try {
      const processed = await processFile(file);
      setAttachment(processed);
      setSelectedPages(
        processed.kind === "pdf"
          ? defaultChatPages(processed.pages.length)
          : [1],
      );
      setPageField("");
      setPageError(null);
    } catch (e) {
      setAttachError(
        friendlyChatAttachError(describeFileError(e, file.name), file.name),
      );
    } finally {
      setProcessingAttach(false);
    }
  }

  function submitChat() {
    const message = input.trim();
    if (message.length < 1) {
      setInputError("Escreva sua pergunta sobre o diagnóstico para enviar.");
      return;
    }
    if (attachment && attachment.kind === "pdf" && selectedPages.length === 0) {
      setPageError(
        `Escolha pelo menos uma página do PDF para enviar (no máximo ${CHAT_ATTACHMENT_PAGE_LIMIT}), ou remova o anexo.`,
      );
      return;
    }
    setInputError(null);
    setPageError(null);
    const chosenPages =
      attachment?.kind === "pdf" ? selectedPages : attachment ? [1] : [];
    const attachmentLabel = attachment
      ? attachment.kind === "pdf"
        ? `${attachment.name} · páginas ${formatChatPages(chosenPages)}`.slice(0, 200)
        : attachment.name
      : null;
    setPending({
      content: message,
      attachmentName: attachmentLabel,
    });
    sendMut.mutate({
      session_id: sessionId,
      message,
      attachment: attachment
        ? {
            name: attachmentLabel ?? attachment.name,
            kind: attachment.kind,
            // Exactly the pages the operator chose, in page order —
            // each caption names its page of the PDF.
            pages: chosenPages.flatMap((page) => {
              const p = attachment.pages[page - 1];
              return p
                ? [
                    {
                      dataBase64: p.dataBase64,
                      mimeType: p.mimeType as string,
                      caption: p.caption,
                    },
                  ]
                : [];
            }),
          }
        : null,
    });
  }

  function applyPageField() {
    if (!attachment || attachment.kind !== "pdf") return;
    const parsed = parseChatPageSelection(
      pageField,
      attachment.pageCount,
      attachment.pages.length,
    );
    if (parsed.error) {
      setPageError(parsed.error);
      return;
    }
    setSelectedPages(parsed.pages);
    setPageError(null);
  }

  return (
    <section
      aria-label="Conversa sobre o diagnóstico"
      className="anim-rise mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
    >
      <div className="section-tick flex items-center gap-2 rounded-t-[var(--radius)] border-b border-[var(--border)] px-4 py-2.5">
        <MessagesSquare
          className="h-4 w-4 shrink-0 text-[var(--accent)]"
          aria-hidden
        />
        <h3 className="text-sm font-bold text-white">
          Conversa sobre o diagnóstico
        </h3>
      </div>
      <p className="border-b border-[var(--border)] px-4 py-2 text-xs leading-relaxed text-[var(--dim)]">
        Continue a discussão sobre esta falha: a IA responde a partir do
        diagnóstico já gerado e desta conversa — os desenhos originais não são
        relidos, por isso a resposta é rápida. Anexe uma foto de campo ou um
        novo desenho quando precisar mostrar algo novo. Num PDF, você escolhe
        quais páginas serão lidas antes de enviar — no máximo{" "}
        {CHAT_ATTACHMENT_PAGE_LIMIT} páginas por mensagem.
      </p>

      <div
        ref={scrollRef}
        className="max-h-[480px] space-y-3 overflow-y-auto px-4 py-4"
      >
        {messagesQuery.isPending ? (
          <p className="flex items-center gap-2 font-mono text-sm text-[var(--dim)]">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Carregando conversa…
          </p>
        ) : messagesQuery.isError ? (
          <p className="text-sm text-[var(--fault)]">
            Não foi possível carregar a conversa agora.
          </p>
        ) : messages.length === 0 && !pending ? (
          <div>
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              Nenhuma mensagem ainda. Pergunte sobre o diagnóstico — por
              exemplo, um detalhe de medição, um valor esperado ou o próximo
              passo da correção.
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {CHAT_SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setInput(s);
                    setInputError(null);
                  }}
                  className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-left text-xs text-[var(--dim)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => <ChatMessageView key={m.id} message={m} />)
        )}
        {pending ? (
          <>
            <div className="flex justify-end">
              <div className="max-w-[88%] rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-3.5 py-2.5 opacity-80 sm:max-w-[80%]">
                <p className="text-xs font-semibold text-[var(--dim)]">
                  Você · enviando…
                </p>
                {pending.attachmentName ? (
                  <p className="mt-1.5 flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-2 py-1 font-mono text-xs text-[var(--accent)]">
                    <Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{pending.attachmentName}</span>
                  </p>
                ) : null}
                <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-[var(--text)]">
                  {pending.content}
                </p>
              </div>
            </div>
            <p className="flex items-center gap-2 font-mono text-xs text-[var(--accent)]">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Especialista consultando o diagnóstico…
            </p>
          </>
        ) : null}
      </div>

      <div className="border-t border-[var(--border)] px-4 py-3">
        {attachment ? (
          <div className="mb-2 rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--well)] px-3 py-2">
            <div className="flex items-center gap-2">
              {attachment.kind === "pdf" ? (
                <FileText
                  className="h-4 w-4 shrink-0 text-[var(--accent)]"
                  aria-hidden
                />
              ) : (
                <ImageIcon
                  className="h-4 w-4 shrink-0 text-[var(--accent)]"
                  aria-hidden
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-white">
                  {attachment.name}
                </p>
                <p className="font-mono text-xs text-[var(--dim)]">
                  {attachment.kind === "pdf"
                    ? selectedPages.length === 0
                      ? `${describeChatPdfPages(attachment.pageCount, attachment.pages.length)} · nenhuma página escolhida ainda`
                      : `${describeChatPdfPages(attachment.pageCount, attachment.pages.length)} · serão enviadas somente as páginas ${formatChatPages(selectedPages)}`
                    : "Foto pronta para enviar"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAttachment(null);
                  setSelectedPages([]);
                  setPageField("");
                  setPageError(null);
                }}
                aria-label="Remover anexo"
                className="flex h-11 w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            {attachment.kind === "pdf" ? (
              <div className="mt-2 border-t border-[var(--border)] pt-2">
                <p className="text-xs leading-relaxed text-[var(--dim)]">
                  Escolha as páginas que serão lidas (no máximo{" "}
                  {CHAT_ATTACHMENT_PAGE_LIMIT} por mensagem): toque nas
                  miniaturas ou digite as páginas. Só as páginas escolhidas
                  são enviadas.
                  {attachment.truncated
                    ? ` Este PDF tem ${attachment.pageCount} páginas; a escolha neste anexo vai até a página ${attachment.pages.length} (teto de páginas preparadas para escolha).`
                    : ""}
                </p>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor="chat-pdf-pages"
                      className="text-xs font-semibold text-[var(--text)]"
                    >
                      Páginas do PDF (ex.: 32 ou 30-33)
                    </label>
                    <input
                      id="chat-pdf-pages"
                      type="text"
                      inputMode="numeric"
                      value={pageField}
                      onChange={(e) => {
                        setPageField(e.target.value);
                        if (pageError) setPageError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          applyPageField();
                        }
                      }}
                      placeholder={`1-${attachment.pages.length}`}
                      className="mt-1 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] placeholder:text-[var(--placeholder)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={applyPageField}
                    className="min-h-11 rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-3 py-2 text-sm font-bold text-[var(--accent)] hover:border-[var(--accent)]"
                  >
                    Usar estas páginas
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPages(
                        defaultChatPages(attachment.pages.length),
                      );
                      setPageError(null);
                    }}
                    className="min-h-11 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                  >
                    Primeiras {CHAT_ATTACHMENT_PAGE_LIMIT}
                  </button>
                </div>
                {pageError ? (
                  <p className="mt-2 text-sm font-semibold text-[var(--fault)]">
                    {pageError}
                  </p>
                ) : null}
                <div
                  className="mt-2 grid max-h-56 grid-cols-4 gap-2 overflow-y-auto pr-1 sm:grid-cols-6"
                  role="group"
                  aria-label="Escolher páginas do PDF pelas miniaturas"
                >
                  {attachment.pages.map((pg, idx) => {
                    const page = idx + 1;
                    const chosen = selectedPages.includes(page);
                    return (
                      <button
                        key={page}
                        type="button"
                        aria-pressed={chosen}
                        aria-label={`${chosen ? "Desmarcar" : "Escolher"} página ${page} do PDF`}
                        onClick={() => {
                          const result = toggleChatPage(
                            selectedPages,
                            page,
                            attachment.pageCount,
                            attachment.pages.length,
                          );
                          setSelectedPages(result.selected);
                          setPageError(result.error);
                        }}
                        className={`overflow-hidden rounded-[var(--radius-sm)] border text-left ${
                          chosen
                            ? "border-[var(--accent)] shadow-[inset_0_0_0_1px_var(--accent)]"
                            : "border-[var(--border)] opacity-75 hover:opacity-100"
                        }`}
                      >
                        <img
                          src={`data:image/jpeg;base64,${pg.thumb}`}
                          alt=""
                          className="block h-14 w-full bg-white object-cover"
                          loading="lazy"
                        />
                        <span
                          className={`block px-1 py-1 text-center font-mono text-xs font-bold ${
                            chosen
                              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "bg-[var(--surface)] text-[var(--dim)]"
                          }`}
                        >
                          pág. {page}
                          {chosen ? " ✓" : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {attachError ? (
          <p className="mb-2 flex items-start gap-2 text-sm text-[var(--fault)]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            {attachError}
          </p>
        ) : null}

        <input
          ref={fileInputRef}
          id="chat-attach-file"
          type="file"
          accept="application/pdf,image/jpeg,image/png"
          className="sr-only"
          onChange={(e) => {
            void handleAttachFile(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
        <input
          ref={cameraInputRef}
          id="chat-attach-camera"
          type="file"
          accept="image/*"
          capture="environment"
          className="sr-only"
          onChange={(e) => {
            void handleAttachFile(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />

        <div className="flex items-end gap-2">
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setAttachMenuOpen((v) => !v)}
              disabled={processingAttach || sendMut.isPending}
              aria-label="Anexar arquivo, foto ou tirar foto com a câmera"
              aria-expanded={attachMenuOpen}
              className="flex h-11 w-11 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-60"
            >
              {processingAttach ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
              ) : (
                <Paperclip className="h-5 w-5" aria-hidden />
              )}
            </button>
            {attachMenuOpen ? (
              <div className="absolute bottom-12 left-0 z-10 w-64 overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface-alt)] shadow-lg">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 px-3 py-3 text-left text-sm font-semibold text-[var(--text)] hover:bg-[var(--accent-soft)]"
                >
                  <ImagePlus
                    className="h-5 w-5 shrink-0 text-[var(--accent)]"
                    aria-hidden
                  />
                  <span>
                    Anexar arquivo ou foto
                    <span className="block font-normal text-xs text-[var(--dim)]">
                      PDF (você escolhe até {CHAT_ATTACHMENT_PAGE_LIMIT}{" "}
                      páginas) ou imagem da galeria/arquivos
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 border-t border-[var(--border)] px-3 py-3 text-left text-sm font-semibold text-[var(--text)] hover:bg-[var(--accent-soft)]"
                >
                  <Camera
                    className="h-5 w-5 shrink-0 text-[var(--accent)]"
                    aria-hidden
                  />
                  <span>
                    Tirar foto agora
                    <span className="block font-normal text-xs text-[var(--dim)]">
                      Abre a câmera do celular (uso em campo)
                    </span>
                  </span>
                </button>
              </div>
            ) : null}
          </div>
          <label htmlFor="chat-message-input" className="sr-only">
            Mensagem sobre o diagnóstico
          </label>
          <textarea
            id="chat-message-input"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              if (inputError) setInputError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!sendMut.isPending) submitChat();
              }
            }}
            rows={2}
            {...FIELDS.sendChatMessage.message}
            placeholder="Pergunte sobre este diagnóstico…"
            className="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-3 py-2.5 text-sm text-[var(--text)] placeholder:text-[var(--placeholder)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={submitChat}
            disabled={sendMut.isPending || processingAttach}
            aria-label="Enviar mensagem"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent)] text-[var(--on-accent)] hover:bg-[var(--accent-bright)] disabled:cursor-wait disabled:opacity-70"
          >
            {sendMut.isPending ? (
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
            ) : (
              <Send className="h-5 w-5" aria-hidden />
            )}
          </button>
        </div>
        {inputError ? (
          <p className="mt-2 text-sm text-[var(--fault)]">{inputError}</p>
        ) : null}
      </div>
    </section>
  );
}

// Status line of a drawing that has no saved reading yet. When the server
// holds the file's bytes, the conversion and the reading run THERE, in
// the background — the note says so and shows the live page progress; a
// failed background job gets a retry button. Without server bytes, the
// drawing keeps the in-page one-time reading of the first question.
// Health badge of a drawing/session (rodada 1, item 3): the server
// classifies every document (complete / reading / failed / partial /
// pending / duplicate-by-content); the badge is that classification in
// clear Portuguese, coloured by kind — ok for complete, âmbar for
// attention, fault for failed, corrente for in-progress.
function HealthBadge(props: { kind: string; badge: string }) {
  const cls =
    props.kind === "complete"
      ? "border-[var(--ok)] text-[var(--ok)]"
      : props.kind === "failed"
        ? "border-[var(--fault)] text-[var(--fault)]"
        : props.kind === "reading"
          ? "border-[var(--accent-dim)] text-[var(--accent)]"
          : props.kind === "duplicate"
            ? "border-[var(--warn-dim)] bg-[var(--warn-soft)] text-[var(--warn)]"
            : "border-[var(--border)] text-[var(--dim)]";
  return (
    <span
      className={`inline-block rounded-[var(--radius-sm)] border px-2 py-0.5 text-xs font-semibold ${cls}`}
    >
      {props.badge}
    </span>
  );
}

// Guided removal of a duplicate document: shown only when the server
// classified the document as a removable duplicate (identical content
// to a complete caderno in the same session). Removal always takes an
// explicit confirmation here, and the server re-checks the rule before
// deleting anything — the complete keeper is never touched.
function DuplicateDocNote(props: {
  detail: string;
  onRemove: () => void;
  removing: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="mt-1.5">
      <p className="flex items-start gap-1.5 text-xs leading-relaxed text-[var(--warn)]">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{props.detail}</span>
      </p>
      {confirming ? (
        <div className="mt-2">
          <p className="text-xs font-semibold text-white">
            Remover este desenho duplicado?
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            Só esta cópia duplicada sai. O desenho completo, a leitura, as
            imagens, os diagnósticos e a conversa da sessão continuam
            salvos. Não dá para desfazer.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={props.onRemove}
              disabled={props.removing}
              className="rounded-[var(--radius-sm)] border border-[var(--fault)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-bold text-[var(--fault)] hover:bg-[var(--fault)] hover:text-white disabled:opacity-60"
            >
              {props.removing ? "Removendo…" : "Remover duplicado"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="mt-1.5 flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] px-3 py-1.5 text-sm font-semibold text-[var(--warn)] hover:border-[var(--warn)]"
        >
          <Trash2 className="h-4 w-4" aria-hidden />
          Remover este duplicado
        </button>
      )}
    </div>
  );
}

function ReadingBackgroundNote(props: {
  jobStatus: string | null;
  jobError: string | null;
  pagesRead: number;
  pageCount: number;
  serverFile: boolean;
  onRetry: (() => void) | null;
}) {
  if (props.jobStatus === "failed") {
    return (
      <div className="mt-1">
        <p className="flex items-start gap-1.5 text-xs leading-relaxed text-[var(--fault)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          A leitura em segundo plano falhou
          {props.jobError ? `: ${props.jobError}` : "."}
        </p>
        {props.onRetry ? (
          <button
            type="button"
            onClick={props.onRetry}
            className="mt-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            Tentar a leitura de novo
          </button>
        ) : null}
      </div>
    );
  }
  if (props.jobStatus === "queued" || props.jobStatus === "running") {
    const pct =
      props.pageCount > 0
        ? Math.min(100, Math.round((props.pagesRead / props.pageCount) * 100))
        : 0;
    return (
      <div className="mt-1.5">
        <div className="flex items-end justify-between gap-2">
          <p className="flex items-start gap-1.5 text-xs leading-relaxed text-[var(--dim)]">
            <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" aria-hidden />
            Leitura em segundo plano no servidor: {props.pagesRead} de{" "}
            {props.pageCount} páginas já lidas — pode sair da página, a
            conversão e a leitura continuam e ficam salvas.
          </p>
          <span className="shrink-0 font-mono text-xl font-semibold leading-none text-[var(--accent)]">
            {pct}%
          </span>
        </div>
        <div
          className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--border)]"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Leitura em segundo plano: ${props.pagesRead} de ${props.pageCount} páginas`}
        >
          <div
            className="progress-live h-full rounded-full bg-[var(--accent)] transition-[width] duration-500 ease-out"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    );
  }
  if (props.serverFile) {
    return (
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        Arquivo salvo no servidor — a conversão e a leitura deste desenho
        rodam em segundo plano, mesmo com a página fechada.
      </p>
    );
  }
  return (
    <p className="mt-1 text-xs text-[var(--dim)]">
      Leitura única na primeira consulta — depois fica salva e não é
      repetida
    </p>
  );
}

// Wires the controls of a standalone folha tab (the scriptless page
// buildStandaloneFolhaHtml produces) FROM this tab. The written
// document is same-origin with its opener, so its elements are reached
// directly: Anterior/Próxima fetch the neighbouring page image from
// the server (getDocumentPageImage) here — where the action channel
// works — and swap the image, the "PÁGINA N DE … DO CADERNO" label
// and the tab title in the written document; Fechar closes the tab,
// and if the browser refuses, guidance is written into the folha tab
// itself. PAN (mouse drag, hand cursor) and mouse-wheel zoom are wired
// the same way, onto the folha image, with the shared math of
// panzoom.ts; the zoom level is shown in #folha-zoom, "Ajustar à
// tela" (or a double click) returns to the fit view, and every page
// change resets pan/zoom. The annotation toolbar is wired the same
// way: this closure owns the tool/colour/shape state — including the
// Texto tool, whose editor is the written page's hidden
// #folha-text-input shown over the folha and committed on Enter or
// blur, with a double click on a placed note reopening it — shapes
// are kept in image pixel coordinates and rendered into the written
// page's #folha-annot SVG overlay (viewBox = the image's natural
// size), so they follow the drawing under pan/zoom; "Salvar como
// foto" exports the folha with its markings as a full-resolution PNG
// download from here. Markings persist per page on the server (rodada 2, item 5), restored on reopen. All state
// (current page, page total, pan/zoom, in-flight flag, annotations)
// lives in this closure, so the folha tab needs no script of its own.
function wireStandaloneFolhaTab(
  win: Window,
  sessionId: number,
  documentId: number,
  startPage: number,
  totalPages: number | null,
  initialDocName: string | null,
  initialImageBase64: string | null,
): void {
  let doc: Document;
  try {
    doc = win.document;
  } catch {
    return;
  }
  const img = doc.getElementById("folha-img") as HTMLImageElement | null;
  const label = doc.getElementById("folha-label");
  const status = doc.getElementById("folha-status");
  const btnPrev = doc.getElementById(
    "btn-prev",
  ) as HTMLButtonElement | null;
  const btnNext = doc.getElementById(
    "btn-next",
  ) as HTMLButtonElement | null;
  const btnClose = doc.getElementById(
    "btn-close",
  ) as HTMLButtonElement | null;
  if (!img || !label || !btnPrev || !btnNext || !btnClose) return;

  // Pan & zoom elements are optional in the guard above only because
  // the nav buttons must keep working even if a future written page
  // lacks them; the current page always carries all three.
  const view = doc.getElementById("folha-view");
  const zoomLabel = doc.getElementById("folha-zoom");
  const btnFit = doc.getElementById("btn-fit") as HTMLButtonElement | null;
  const btnZoomIn = doc.getElementById(
    "btn-zoom-in",
  ) as HTMLButtonElement | null;
  const btnZoomOut = doc.getElementById(
    "btn-zoom-out",
  ) as HTMLButtonElement | null;
  // The annotation overlay: an SVG absolutely covering the folha
  // image's layout box. applyPz transforms it with the SAME
  // translate/scale as the image, so the shapes drawn into it (in
  // image coordinates) follow the drawing under pan/zoom.
  const svg = doc.getElementById("folha-annot");

  let page = startPage;
  let total = totalPages;
  // Cópia offline (correções pontuais): a folha consultada na aba
  // avulsa entra na cópia igual à do visualizador interno — antes
  // ela simplesmente não era guardada. Mesma fila por página, com
  // descarga ao navegar/fechar; o produce lê imagem/marcações mais
  // recentes da página no despacho.
  let currentDocName = initialDocName;
  let currentImageBase64 = initialImageBase64;
  const offlineQueue = new OfflineFolhaSaveQueue(saveOfflineFolha);
  const flushOfflineSave = () => {
    void offlineQueue.flush();
  };
  let busy = false;
  let pz: PanZoom = PAN_ZOOM_FIT;
  // The current fit state (scale 1, sheet centred in #folha-view),
  // recomputed by layoutFit whenever the view or the sheet changes.
  let fitPz: PanZoom = PAN_ZOOM_FIT;

  // Ajustes finos (Design 6): the live pan/zoom calibration saved in
  // this browser (viewerTuning.ts) — the same values the in-app
  // viewer uses. The written page's sliders (wired further below)
  // update this object and persist it; every zoom/clamp in this
  // wiring honours it.
  let tuning: ViewerTuning = loadViewerTuning();
  const tuningLimits = (): PanZoomLimits => ({
    min: tuning.minZoom,
    max: tuning.maxZoom,
  });

  // Design 2: off buttons carry aria-disabled (never the disabled
  // attribute), so they stay clickable and a tap EXPLAINS why they
  // are off — the reason goes to #folha-status for a few seconds and
  // is also the button's title while it is off (for the mouse).
  const setBtnOff = (btn: HTMLButtonElement | null, off: boolean) => {
    if (!btn) return;
    if (off) btn.setAttribute("aria-disabled", "true");
    else btn.removeAttribute("aria-disabled");
  };
  const btnIsOff = (btn: HTMLButtonElement | null): boolean =>
    btn?.getAttribute("aria-disabled") === "true";
  let statusTimer: number | null = null;
  const explainDisabled = (reason: string) => {
    if (!status) return;
    status.textContent = reason;
    if (statusTimer != null) window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      if (status.textContent === reason) status.textContent = "";
    }, 4500);
  };
  const REASON_FIT = "A folha já está inteira na tela, ajustada.";
  const reasonZoomMin = () =>
    `Zoom mínimo: a folha já está em ${Math.round(tuning.minZoom * 100)}% do tamanho ajustado à tela.`;
  const reasonZoomMax = () =>
    `Zoom máximo: a folha já está em ${Math.round(tuning.maxZoom * 100)}% do tamanho ajustado à tela.`;
  const REASON_UNDO =
    "Nada para desfazer nesta página: nenhuma marcação foi alterada ainda.";
  const REASON_CLEAR = "Nada para limpar: esta página ainda não tem marcações.";
  const REASON_PREV = "Você já está na primeira página do caderno.";
  const REASON_NEXT = "Você já está na última página do caderno.";

  const applyPz = () => {
    const transform = `translate(${pz.tx}px, ${pz.ty}px) scale(${pz.scale})`;
    img.style.transform = transform;
    // The annotation overlay shares the image's transform, so the
    // markings move and zoom together with the drawing.
    if (svg) svg.style.transform = transform;
    if (zoomLabel) {
      zoomLabel.textContent = `${Math.round(pz.scale * 100)}%`;
    }
    if (btnFit) {
      const off = panZoomAtFit(pz, fitPz);
      setBtnOff(btnFit, off);
      btnFit.title = off ? REASON_FIT : "Ajustar à tela: mostra a folha inteira";
    }
    if (btnZoomIn) {
      const off = pz.scale >= tuning.maxZoom - 0.001;
      setBtnOff(btnZoomIn, off);
      btnZoomIn.title = off ? reasonZoomMax() : "Aumentar zoom (+)";
    }
    if (btnZoomOut) {
      const off = pz.scale <= tuning.minZoom + 0.001;
      setBtnOff(btnZoomOut, off);
      btnZoomOut.title = off ? reasonZoomMin() : "Diminuir zoom (−)";
    }
  };
  const resetPz = () => {
    cancelPzTween();
    pz = fitPz;
    applyPz();
  };
  // "Ajustar à tela" as a GLIDE (Design 5): ~320 ms ease-out back to
  // the fit state instead of the instant jump; direct under reduced
  // motion. Any direct gesture cancels the tween (see cancelPzTween
  // calls in the wheel/pointer/zoom/page-change paths).
  let pzTween: { cancel: () => void } | null = null;
  function cancelPzTween() {
    pzTween?.cancel();
    pzTween = null;
  }
  const resetPzSmooth = () => {
    if (
      panZoomAtFit(pz, fitPz) ||
      win.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      resetPz();
      return;
    }
    cancelPzTween();
    pzTween = animatePanZoom({
      from: pz,
      to: fitPz,
      durationMs: tuning.fitDurationMs,
      requestFrame: (cb) => win.requestAnimationFrame(cb),
      cancelFrame: (id) => win.cancelAnimationFrame(id),
      onFrame: (frame) => {
        pz = frame;
        applyPz();
      },
    });
  };
  // Fit layout (ajuste fino 2026-12-09 — "para a folha aparecer
  // inteira"): the sheet's layout size is the largest that fits
  // #folha-view on BOTH axes and the fit state centres it, so the
  // whole folha is on screen at once. The view itself now takes the
  // height left under the header (flex column at 100dvh in
  // folha.ts), so no page scroll remains to hide the sheet's top
  // behind the header — the phone failure this fixes. The SVG
  // overlay is sized to the same box as the image, or the markings
  // (viewBox = natural size, preserveAspectRatio="none") would
  // stretch over the whole view instead of the sheet. `recenter`
  // forces the fit state (a freshly loaded page always opens whole);
  // otherwise a view still AT the fit state follows the new fit and
  // a zoomed view is only re-clamped into the new bounds.
  const layoutFit = (recenter: boolean) => {
    if (!view || !img.naturalWidth || !img.naturalHeight) return;
    cancelPzTween();
    const vw = view.clientWidth;
    const vh = view.clientHeight;
    if (!vw || !vh) return;
    const s = Math.min(vw / img.naturalWidth, vh / img.naturalHeight);
    const w = Math.max(1, Math.floor(img.naturalWidth * s));
    const h = Math.max(1, Math.floor(img.naturalHeight * s));
    img.style.width = `${w}px`;
    img.style.height = `${h}px`;
    if (svg) {
      svg.style.width = `${w}px`;
      svg.style.height = `${h}px`;
    }
    const prevFit = fitPz;
    fitPz = { scale: 1, tx: (vw - w) / 2, ty: (vh - h) / 2 };
    const atFit =
      pz.scale === 1 &&
      Math.abs(pz.tx - prevFit.tx) < 1 &&
      Math.abs(pz.ty - prevFit.ty) < 1;
    if (recenter || atFit) {
      pz = fitPz;
    } else {
      pz = clampPanZoom(pz, vw, vh, w, h, tuningLimits());
    }
    applyPz();
  };
  // Zoom −/+ (melhoria 5): botões na barra e teclas +/−/0 ampliam a
  // partir do CENTRO da folha — sem roda do mouse e sem pinça, o
  // operador ainda aproxima a área que está estudando.
  const zoomByCenter = (factor: number) => {
    if (!view) return;
    cancelPzTween();
    pz = zoomPanZoomAt(
      pz,
      view.clientWidth / 2,
      view.clientHeight / 2,
      factor,
      view.clientWidth,
      view.clientHeight,
      img.offsetWidth,
      img.offsetHeight,
      tuningLimits(),
    );
    applyPz();
  };

  // Shape annotations: toolbar elements of the written page. All
  // optional in the same spirit as the pan/zoom elements above — the
  // nav buttons must keep working even if a future written page lacks
  // the toolbar; the current page always carries all of them.
  const toolBtns: Record<AnnotTool, HTMLButtonElement | null> = {
    move: doc.getElementById("tool-move") as HTMLButtonElement | null,
    ellipse: doc.getElementById("tool-ellipse") as HTMLButtonElement | null,
    rect: doc.getElementById("tool-rect") as HTMLButtonElement | null,
    arrow: doc.getElementById("tool-arrow") as HTMLButtonElement | null,
    text: doc.getElementById("tool-text") as HTMLButtonElement | null,
  };
  const swatches = Array.from(doc.querySelectorAll<HTMLElement>(".swatch"));
  const btnUndo = doc.getElementById("btn-undo") as HTMLButtonElement | null;
  const btnClear = doc.getElementById("btn-clear") as HTMLButtonElement | null;
  const btnClearAll = doc.getElementById(
    "btn-clear-all",
  ) as HTMLButtonElement | null;
  const btnSave = doc.getElementById("btn-save") as HTMLButtonElement | null;
  const btnHelp = doc.getElementById("btn-help") as HTMLButtonElement | null;
  const helpPanel = doc.getElementById("folha-help");
  const annotPagesBadge = doc.getElementById("folha-annot-pages");
  let tool: AnnotTool = "move";
  let annotColor: string = DEFAULT_ANNOT_COLOR;
  let shapes: AnnotShape[] = [];
  let draft: AnnotShape | null = null;
  // The SELECTED drawn shape (resize): a press that grabs a shape
  // selects it and a freshly drawn shape is selected on commit, so
  // its resize handles stay on screen after the drop; pressing a
  // handle starts a resize (see the pointer handlers below). The
  // same contract as the in-app viewer (FolhaViewer).
  let selected: number | null = null;
  // Per-page persistence (impacto 2): marcações guardadas por página
  // nesta aba — Anterior/Próxima salva a página atual nestes mapas e
  // restaura a de destino, em vez de apagar tudo.
  const shapesByPage = new Map<number, AnnotShape[]>();
  const undoByPage = new Map<number, AnnotShape[][]>();
  // Persistência no servidor (rodada 2, item 5), pelo opener: mesma
  // trava do visualizador interno — nenhum salvamento sai antes de o
  // carregamento voltar (não apagar o guardado com a lista vazia
  // inicial); se o carregamento falhar, nada é salvo por cima.
  let annotLoaded = false;
  let annotLoadFailed = false;
  const lastSavedAnnot = new Map<number, string>();
  // Fila de salvamento POR PÁGINA (conserto da corrida, validação da
  // rodada 2), a mesma do visualizador interno: agendar B nunca
  // sobrescreve a pendência de A, a descarga ao navegar/fechar
  // despacha todas, e a trava anti-apagar vive na fila — nada sai
  // antes de o carregamento voltar; quando ele volta, todas as
  // páginas marcadas antes dele são salvas, não só a atual.
  const annotQueue = new AnnotationSaveQueue(
    async (savePage, list) => {
      await api.savePageAnnotations({
        session_id: sessionId,
        document_id: documentId,
        page: savePage,
        shapes: list,
      });
    },
    {
      onSaved: (savePage, list) =>
        lastSavedAnnot.set(savePage, JSON.stringify(list)),
      onError: () => {
        if (status && !win.closed) {
          status.textContent =
            "Não foi possível guardar as marcações agora — elas continuam nesta aba.";
        }
      },
    },
  );
  const flushAnnotSave = () => {
    void annotQueue.flush();
  };
  // Fechar a aba pelo X também descarrega as pendências — das
  // marcações e da cópia offline.
  win.addEventListener("beforeunload", () => {
    flushAnnotSave();
    flushOfflineSave();
  });
  win.addEventListener("pagehide", flushOfflineSave);
  // Undo history (operator request 2026-12-09: Ctrl+Z desfaz as 10
  // últimas alterações) — the same contract as the in-app viewer: a
  // stack of snapshots of `shapes`, one pushed BEFORE each committed
  // change (shape drawn, note committed/edited/removed, drag
  // dropped, Limpar); Ctrl+Z and Desfazer pop the newest one back.
  // A drag snapshots the list when the grab starts (dragStartShapes)
  // and pushes it when the drop lands — one drag, one undo step.
  let undoStack: AnnotShape[][] = [];
  let dragStartShapes: AnnotShape[] | null = null;
  const pushUndo = () => {
    undoStack = pushUndoSnapshot(undoStack, shapes);
  };
  const pushDragUndo = () => {
    const start = dragStartShapes;
    dragStartShapes = null;
    if (start && start !== shapes) {
      undoStack = pushUndoSnapshot(undoStack, start);
    }
  };

  const renderAnnot = () => {
    if (btnUndo) {
      const off = undoStack.length === 0;
      setBtnOff(btnUndo, off);
      btnUndo.title = off ? REASON_UNDO : "Desfazer a última alteração (Ctrl+Z)";
    }
    if (btnClear) {
      const off = shapes.length === 0;
      setBtnOff(btnClear, off);
      btnClear.title = off
        ? REASON_CLEAR
        : "Limpar página: apaga as marcações desta página (Ctrl+Z desfaz)";
    }
    if (btnClearAll) {
      let marked = 0;
      for (const list of shapesByPage.values()) {
        if (list.length > 0) marked += 1;
      }
      if (shapes.length > 0 && !(shapesByPage.get(page)?.length)) {
        marked += 1;
      }
      const off = marked === 0 || annotLoadFailed;
      setBtnOff(btnClearAll, off);
      btnClearAll.title = annotLoadFailed
        ? "As marcações guardadas não puderam ser carregadas nesta aba"
        : marked === 0
          ? "Nada para limpar: nenhuma página deste desenho tem marcações guardadas"
          : "Limpar tudo: apaga as marcações guardadas de todas as páginas deste desenho (pede confirmação)";
    }
    // Persistência: estado final da página vai ao servidor. O guarda
    // único (syncAnnotationPageState, o mesmo do visualizador
    // interno) cancela a pendência quando o estado volta ao último
    // salvo dentro do debounce — desenhar e desfazer/limpar em
    // menos de 500 ms não guarda a marcação apagada.
    syncAnnotationPageState(
      annotQueue,
      page,
      shapes,
      lastSavedAnnot.get(page),
      annotLoaded,
    );
    // Keep the per-page maps + badge current with the live page.
    shapesByPage.set(page, [...shapes]);
    undoByPage.set(page, [...undoStack]);
    // Cópia offline da folha consultada nesta aba. Só depois de o
    // carregamento das marcações assentar (senão a cópia sairia sem
    // as marcações restauradas e poderia sobrescrever uma cópia
    // boa); o renderAnnot do fim do carregamento agenda a primeira.
    if ((annotLoaded || annotLoadFailed) && currentImageBase64) {
      const scheduledPage = page;
      const scheduledImage = currentImageBase64;
      const scheduledDocName =
        currentDocName ?? `desenho ${documentId}`;
      const scheduledTotal = total;
      offlineQueue.schedule(
        sessionId,
        documentId,
        scheduledPage,
        async () => {
          const currentShapes =
            scheduledPage === page
              ? [...shapes]
              : [...(shapesByPage.get(scheduledPage) ?? [])];
          const dataBase64 = await renderAnnotatedJpegBase64(
            scheduledImage,
            currentShapes,
          );
          return {
            sessionId,
            documentId,
            docName: scheduledDocName,
            page: scheduledPage,
            totalPages: scheduledTotal,
            dataBase64,
            shapes: currentShapes,
            savedAt: new Date().toISOString(),
          };
        },
      );
    }
    if (annotPagesBadge) {
      let count = 0;
      for (const list of shapesByPage.values()) {
        if (list.length > 0) count += 1;
      }
      if (count > 0) {
        annotPagesBadge.style.display = "inline-block";
        annotPagesBadge.textContent = `● ${count} ${count === 1 ? "página com marcações" : "páginas com marcações"}`;
      } else {
        annotPagesBadge.style.display = "none";
        annotPagesBadge.textContent = "";
      }
    }
    if (!svg) return;
    const w = img.naturalWidth || 1350;
    const h = img.naturalHeight || Math.round(w * 0.707);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const all = draft ? [...shapes, draft] : shapes;
    for (const s of all) svg.appendChild(createSvgShape(doc, s, w));
    // Selection overlay (resize): the selected drawn shape gets a
    // dashed box + handle squares, sized for the screen at the
    // current zoom (~16px squares, from the image's bounding rect,
    // which already includes the pan/zoom transform).
    const selShape = selected != null ? shapes[selected] : undefined;
    if (selShape && selShape.kind !== "text") {
      const rect = img.getBoundingClientRect();
      const handleSize =
        rect.width > 0
          ? Math.min(
              w * 0.09,
              Math.max(annotStrokeWidth(w) * 3, (16 * w) / rect.width),
            )
          : annotStrokeWidth(w) * 5;
      svg.appendChild(createSelectionOverlay(doc, selShape, w, handleSize));
    }
  };
  // Restaura as marcações guardadas no servidor (rodada 2, item 5).
  void (async () => {
    try {
      const res = await api.getPageAnnotations({
        session_id: sessionId,
        document_id: documentId,
      });
      if (win.closed) return;
      for (const entry of res.pages) {
        const clean = sanitizeAnnotShapes(entry.shapes);
        if (!clean) continue;
        lastSavedAnnot.set(entry.page, JSON.stringify(clean));
        if (!annotQueue.isDirtyBeforeLoad(entry.page)) {
          shapesByPage.set(entry.page, clean);
        }
      }
      annotLoaded = true;
      if (!annotQueue.isDirtyBeforeLoad(page)) {
        shapes = [...(shapesByPage.get(page) ?? [])];
      }
      // Todas as páginas marcadas antes do carregamento são salvas
      // agora — não só a que está na tela (conserto da corrida).
      annotQueue.finishLoad();
      renderAnnot();
    } catch {
      annotQueue.failLoad();
      annotLoadFailed = true;
      if (status && !win.closed) {
        status.textContent =
          "As marcações guardadas não puderam ser carregadas; as desta aba não serão salvas por cima delas.";
      }
      renderAnnot();
    }
  })();
  // "Como usar" (impacto 1): botão junto à barra alterna o painel de
  // ajuda com as 5 linhas (Mover, desenhar, Texto+ESC, Ctrl+Z, zoom).
  if (btnHelp && helpPanel) {
    btnHelp.addEventListener("click", () => {
      const open = helpPanel.classList.toggle("open");
      btnHelp.classList.toggle("active", open);
      btnHelp.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }
  // Ajustes finos (Design 6): o botão alterna o painel de calibração
  // e os seis controles deslizantes da página escrita atualizam o
  // `tuning` desta fiação na hora, salvam em localStorage (os mesmos
  // valores que o visualizador interno usa) e re-aplicam os limites
  // à vista atual. Formatos de leitura idênticos aos da página
  // escrita (folha.ts) e do painel interno (FolhaViewer.tsx).
  const btnTuning = doc.getElementById(
    "btn-tuning",
  ) as HTMLButtonElement | null;
  const tuningPanel = doc.getElementById("folha-tuning");
  if (btnTuning && tuningPanel) {
    btnTuning.addEventListener("click", () => {
      const open = tuningPanel.classList.toggle("open");
      btnTuning.classList.toggle("active", open);
      btnTuning.setAttribute("aria-expanded", open ? "true" : "false");
      layoutFit(false);
    });
  }
  const tuneControls: {
    key: keyof ViewerTuning;
    id: string;
    format: (v: number) => string;
  }[] = [
    {
      key: "zoomStep",
      id: "tune-zoom-step",
      format: (v) => `×${v.toFixed(2)} por toque`,
    },
    {
      key: "wheelSensitivity",
      id: "tune-wheel",
      format: (v) =>
        `${Math.round((v / VIEWER_TUNING_DEFAULTS.wheelSensitivity) * 100)}% do padrão`,
    },
    {
      key: "fitDurationMs",
      id: "tune-fit",
      format: (v) => (v === 0 ? "desligado (salto direto)" : `${Math.round(v)} ms`),
    },
    {
      key: "panStep",
      id: "tune-pan",
      format: (v) => `${Math.round(v)} px por toque`,
    },
    { key: "minZoom", id: "tune-min", format: (v) => `${Math.round(v * 100)}%` },
    { key: "maxZoom", id: "tune-max", format: (v) => `${Math.round(v * 100)}%` },
  ];
  const tuneReset = doc.getElementById(
    "tune-reset",
  ) as HTMLButtonElement | null;
  const tuneState = doc.getElementById("tune-state");
  const syncTuningUi = () => {
    for (const c of tuneControls) {
      const input = doc.getElementById(c.id) as HTMLInputElement | null;
      const out = doc.getElementById(`${c.id}-out`);
      if (input) input.value = String(tuning[c.key]);
      if (out) out.textContent = c.format(tuning[c.key]);
    }
    const isDefault = tuningIsDefault(tuning);
    if (tuneReset) {
      tuneReset.disabled = isDefault;
      tuneReset.title = isDefault
        ? "Os valores já são os padrões"
        : "Voltar todos os ajustes aos valores padrão";
    }
    if (tuneState) {
      tuneState.textContent = isDefault ? "Valores padrão ativos." : "";
    }
  };
  const applyTuning = (next: ViewerTuning) => {
    tuning = next;
    saveViewerTuning(tuning);
    syncTuningUi();
    // Uma vista ampliada além de um limite recém-estreitado volta ao
    // limite na hora; applyPz renova os estados dos botões de zoom.
    if (view) {
      pz = clampPanZoom(
        pz,
        view.clientWidth,
        view.clientHeight,
        img.offsetWidth,
        img.offsetHeight,
        tuningLimits(),
      );
    }
    applyPz();
  };
  for (const c of tuneControls) {
    const input = doc.getElementById(c.id) as HTMLInputElement | null;
    if (!input) continue;
    input.addEventListener("input", () => {
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      const next = { ...tuning, [c.key]: value };
      // Os limites nunca se cruzam: quem empurra um empurra o outro.
      if (c.key === "minZoom" && next.minZoom >= next.maxZoom) {
        next.maxZoom = next.minZoom + 0.5;
      }
      if (c.key === "maxZoom" && next.maxZoom <= next.minZoom) {
        next.minZoom = next.maxZoom - 0.5;
      }
      applyTuning(next);
    });
  }
  if (tuneReset) {
    tuneReset.addEventListener("click", () => {
      applyTuning({ ...VIEWER_TUNING_DEFAULTS });
    });
  }
  syncTuningUi();
  // Collapsible toolbar (operator request 2026-12-09 — the same
  // grouping as the in-app viewer): the written page opens with
  // #folha-tools hidden; #btn-tools in the nav row expands/collapses
  // it (ferramentas de anotação, cores, Desfazer, Limpar, Salvar como
  // foto, Como usar e Fechar moram lá dentro). Collapsing also closes
  // the help panel, and every toggle re-fits the sheet to the area
  // the header leaves (layoutFit(true) recentres at the fit state).
  const btnTools = doc.getElementById(
    "btn-tools",
  ) as HTMLButtonElement | null;
  const toolsPanel = doc.getElementById("folha-tools");
  if (btnTools && toolsPanel) {
    btnTools.addEventListener("click", () => {
      const open = toolsPanel.classList.toggle("open");
      btnTools.setAttribute("aria-expanded", open ? "true" : "false");
      btnTools.textContent = open
        ? "Ocultar ferramentas ▴"
        : "Mostrar ferramentas ▾";
      if (!open && helpPanel && btnHelp) {
        helpPanel.classList.remove("open");
        btnHelp.classList.remove("active");
        btnHelp.setAttribute("aria-expanded", "false");
      }
      if (!open && tuningPanel && btnTuning) {
        tuningPanel.classList.remove("open");
        btnTuning.classList.remove("active");
        btnTuning.setAttribute("aria-expanded", "false");
      }
      layoutFit(true);
    });
  }
  // Text notes (the "Texto" tool): the written page carries a hidden
  // #folha-text-input; this closure shows it over the folha at the
  // clicked point (position and font size computed from the image's
  // bounding rect, which already includes the pan/zoom transform, so
  // the words are typed at the size they will have on the drawing),
  // and commits on Enter (which also disarms Texto, back to
  // Mover) or blur. A committed note is a "text" shape
  // in image coordinates — rendered by renderAnnot into the overlay,
  // exported by "Salvar como foto", undone/cleared like the shapes.
  // A double click on a placed note reopens the editor over it.
  const textInput = doc.getElementById(
    "folha-text-input",
  ) as HTMLInputElement | null;
  let textEdit: {
    x: number;
    y: number;
    index: number; // -1 = new note; otherwise its position in shapes
    color: string;
  } | null = null;
  const hideTextInput = () => {
    if (textInput) textInput.style.display = "none";
  };
  const commitTextEdit = () => {
    if (!textEdit) return;
    const cur = textEdit;
    textEdit = null;
    hideTextInput();
    const value = textInput ? textInput.value.trim() : "";
    if (cur.index >= 0) {
      const existing = shapes[cur.index];
      // Re-committing the same words changes nothing — no undo step.
      if (existing && value && value === (existing.text ?? "")) {
        renderAnnot();
        return;
      }
      pushUndo();
      shapes = value
        ? shapes.map((s, i) => (i === cur.index ? { ...s, text: value } : s))
        : shapes.filter((_, i) => i !== cur.index);
    } else if (value) {
      pushUndo();
      shapes = [
        ...shapes,
        {
          kind: "text",
          x1: cur.x,
          y1: cur.y,
          x2: cur.x,
          y2: cur.y,
          color: cur.color,
          text: value,
        },
      ];
    }
    renderAnnot();
  };
  const cancelTextEdit = () => {
    textEdit = null;
    hideTextInput();
  };
  const openTextEdit = (
    x: number,
    y: number,
    index: number,
    initial: string,
  ) => {
    commitTextEdit();
    if (!textInput || !view) return;
    const existing = index >= 0 ? shapes[index] : undefined;
    const color = existing?.color ?? annotColor;
    textEdit = { x, y, index, color };
    const ir = img.getBoundingClientRect();
    const vr = view.getBoundingClientRect();
    const nw = img.naturalWidth || 1350;
    const scale = ir.width / nw;
    textInput.value = initial;
    textInput.style.display = "block";
    textInput.style.left = `${ir.left - vr.left + x * scale}px`;
    textInput.style.top = `${ir.top - vr.top + y * scale}px`;
    textInput.style.fontSize = `${Math.max(11, annotTextFontSize(nw) * scale)}px`;
    textInput.style.color = color;
    textInput.style.borderColor = color;
    textInput.focus();
    textInput.select();
  };
  if (textInput) {
    textInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === "Escape") {
        // Enter and ESC are both "terminei de digitar" keys: they
        // CONFIRM the note instead of discarding it and disarm the
        // Texto tool (back to Mover), so the next tap/click on the
        // folha no longer stacks another text box. ESC got this
        // behaviour on 2026-12-09; Enter joined it on 2026-12-11
        // after the operator typed a note on the phone, pressed
        // Enter on the mobile keyboard and the Texto tool stayed
        // active ("ela continua ativa"). Blurring explicitly also
        // closes the mobile keyboard. (setTool is declared just
        // below; by the time a key is pressed it exists, and its
        // own commit is a no-op — the note is already committed.
        // The document-level ESC listener below also lands in
        // Mover, harmlessly.)
        e.preventDefault();
        commitTextEdit();
        textInput.blur();
        setTool("move");
      }
    });
    textInput.addEventListener("blur", () => commitTextEdit());
    textInput.addEventListener("pointerdown", (e: PointerEvent) =>
      e.stopPropagation(),
    );
    textInput.addEventListener("wheel", (e: WheelEvent) =>
      e.stopPropagation(),
    );
  }
  const setTool = (next: AnnotTool) => {
    // Switching tools finalizes a note still being typed.
    commitTextEdit();
    tool = next;
    for (const key of Object.keys(toolBtns) as AnnotTool[]) {
      toolBtns[key]?.classList.toggle("active", key === next);
    }
    img.classList.toggle("draw", next !== "move" && next !== "text");
    img.classList.toggle("textcur", next === "text");
  };
  toolBtns.move?.addEventListener("click", () => setTool("move"));
  toolBtns.ellipse?.addEventListener("click", () => setTool("ellipse"));
  toolBtns.rect?.addEventListener("click", () => setTool("rect"));
  toolBtns.arrow?.addEventListener("click", () => setTool("arrow"));
  toolBtns.text?.addEventListener("click", () => setTool("text"));
  // ESC disarms the active annotation tool and returns to Mover
  // (operator request 2026-12-09: after confirming a note the Texto
  // tool stayed armed — "a função caixa de texto fica ativa
  // direto" — so the next click stacked another text box). This
  // document listener also receives the ESC typed inside the note
  // editor (its own listener above commits the note first; the
  // event keeps bubbling), and setTool itself finalizes any note
  // still open, so every ESC path ends in Mover.
  const undoLast = () => {
    // A note still being typed is finalized first (its commit pushes
    // its own snapshot), so Ctrl+Z right after typing undoes that
    // note — the same contract as the Desfazer button.
    commitTextEdit();
    const prev = undoStack[undoStack.length - 1];
    if (!prev) return;
    undoStack = undoStack.slice(0, -1);
    shapes = prev;
    draft = null;
    // The restored list may not hold the selected shape at the same
    // index — drop the selection rather than point at another shape.
    selected = null;
    renderAnnot();
  };
  // Ctrl+Z undoes the last annotation change (operator request
  // 2026-12-09), up to the 10 kept in the undo stack. Inside the
  // note input the chord keeps its native meaning (undoing typed
  // words), so an event targeted at the input passes untouched;
  // Ctrl+Shift+Z (redo) is not claimed.
  doc.addEventListener("keydown", (e: KeyboardEvent) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      (e.key === "z" || e.key === "Z")
    ) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) {
        return;
      }
      e.preventDefault();
      undoLast();
      return;
    }
    // Zoom por teclado (melhoria 5): +/− aproximam e afastam, 0 volta
    // ao ajuste à tela. Dentro da caixa de texto as teclas continuam
    // sendo texto (sinais e números fazem parte da observação).
    {
      const t = e.target as HTMLElement | null;
      const inField = Boolean(
        t &&
          (t.tagName === "INPUT" ||
            t.tagName === "TEXTAREA" ||
            t.tagName === "SELECT"),
      );
      if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey && !textEdit) {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          zoomByCenter(tuning.zoomStep);
          return;
        }
        if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          zoomByCenter(1 / tuning.zoomStep);
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          resetPzSmooth();
          return;
        }
        // Setas deslocam a folha quando ELA está em foco (Tab).
        if (view && t === view && e.key.startsWith("Arrow")) {
          e.preventDefault();
          cancelPzTween();
          const step = tuning.panStep;
          const dx =
            e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0;
          const dy =
            e.key === "ArrowUp" ? step : e.key === "ArrowDown" ? -step : 0;
          pz = clampPanZoom(
            { scale: pz.scale, tx: pz.tx + dx, ty: pz.ty + dy },
            view.clientWidth,
            view.clientHeight,
            img.offsetWidth,
            img.offsetHeight,
            tuningLimits(),
          );
          applyPz();
          return;
        }
      }
    }
    if (e.key !== "Escape") return;
    if (tool !== "move") setTool("move");
  });
  for (const sw of swatches) {
    sw.addEventListener("click", () => {
      annotColor = sw.dataset.color ?? DEFAULT_ANNOT_COLOR;
      for (const other of swatches) {
        other.classList.toggle("active", other === sw);
      }
    });
  }
  if (btnUndo) {
    btnUndo.addEventListener("click", () => {
      if (btnIsOff(btnUndo)) {
        explainDisabled(REASON_UNDO);
        return;
      }
      undoLast();
    });
  }
  if (btnClear) {
    btnClear.addEventListener("click", () => {
      if (btnIsOff(btnClear)) {
        explainDisabled(REASON_CLEAR);
        return;
      }
      cancelTextEdit();
      if (shapes.length > 0) pushUndo();
      shapes = [];
      draft = null;
      selected = null;
      renderAnnot();
    });
  }
  if (btnClearAll) {
    let confirmingClearAll = false;
    let confirmTimer: number | null = null;
    btnClearAll.addEventListener("click", () => {
      if (btnIsOff(btnClearAll)) {
        explainDisabled(
          annotLoadFailed
            ? "As marcações guardadas não puderam ser carregadas nesta aba."
            : "Nada para limpar: nenhuma página deste desenho tem marcações guardadas.",
        );
        return;
      }
      if (!confirmingClearAll) {
        confirmingClearAll = true;
        btnClearAll.textContent = "Apagar todas? Toque de novo";
        explainDisabled(
          "Limpar tudo apaga as marcações guardadas de todas as páginas deste desenho. Toque de novo para confirmar — não dá para desfazer.",
        );
        if (confirmTimer != null) window.clearTimeout(confirmTimer);
        confirmTimer = window.setTimeout(() => {
          confirmingClearAll = false;
          btnClearAll.textContent = "Limpar tudo";
        }, 6000);
        return;
      }
      confirmingClearAll = false;
      btnClearAll.textContent = "Limpar tudo";
      if (confirmTimer != null) window.clearTimeout(confirmTimer);
      void (async () => {
        try {
          annotQueue.cancelAll();
          await annotQueue.whenIdle();
          await api.clearPageAnnotations({
            session_id: sessionId,
            document_id: documentId,
          });
          shapesByPage.clear();
          undoByPage.clear();
          undoStack = [];
          lastSavedAnnot.clear();
          lastSavedAnnot.set(page, "[]");
          cancelTextEdit();
          shapes = [];
          draft = null;
          selected = null;
          renderAnnot();
          if (status) {
            status.textContent =
              "Marcações de todas as páginas apagadas.";
          }
        } catch {
          // O apagar falhou: pendências canceladas voltam para a fila.
          for (const [p, list] of shapesByPage) {
            if (list.length > 0) annotQueue.schedule(p, list);
          }
          if (status) {
            status.textContent =
              "Não foi possível apagar as marcações agora. Tente de novo.";
          }
        }
      })();
    });
  }
  if (btnSave) {
    btnSave.addEventListener("click", () => {
      // A note still being typed belongs in the photo too.
      commitTextEdit();
      void (async () => {
        try {
          await exportAnnotatedPng(
            img.src,
            shapes,
            `folha-${page}-anotada.png`,
          );
          if (status) {
            status.textContent =
              "Foto salva — verifique a pasta de downloads do navegador.";
          }
        } catch {
          if (status) {
            status.textContent = "Não foi possível gerar a foto desta folha.";
          }
        }
      })();
    });
  }
  // The written image may finish loading after the wiring runs; the
  // overlay's viewBox follows its natural size.
  img.addEventListener("load", renderAnnot);

  if (view) {
    // Mouse-wheel zoom centred on the cursor; preventDefault (with a
    // non-passive listener) keeps the folha tab itself from scrolling.
    view.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        e.preventDefault();
        // While a note is being typed the view stays put — zooming
        // would leave the editor floating away from its note.
        if (textEdit) return;
        cancelPzTween();
        const rect = view.getBoundingClientRect();
        pz = zoomPanZoomAt(
          pz,
          e.clientX - rect.left,
          e.clientY - rect.top,
          wheelZoomFactor(e.deltaY, e.deltaMode, tuning.wheelSensitivity),
          view.clientWidth,
          view.clientHeight,
          img.offsetWidth,
          img.offsetHeight,
          tuningLimits(),
        );
        applyPz();
      },
      { passive: false },
    );
    // PAN: drag with the left mouse button (hand cursor; grabbing
    // while dragging). Pointer capture keeps the drag alive outside
    // the image. With a shape tool active the same drag DRAWS instead:
    // the pointer position is converted to image pixel coordinates
    // through the image's bounding rect (which already includes the
    // pan/zoom transform), so the preview and the committed shape sit
    // exactly on the drawing at any zoom.
    let drag: {
      pointerId: number;
      startX: number;
      startY: number;
      tx: number;
      ty: number;
    } | null = null;
    let draw: { pointerId: number } | null = null;
    // Dragging a PLACED text note along the folha (the Mover tool,
    // or the Texto tool pressing on an existing note): the note's
    // index in `shapes` and the grab offset (pointer in image
    // coordinates minus the note's top-left), so the box follows
    // the pointer without jumping. Moves rewrite the note's
    // top-left in `shapes` (clamped to the folha) and re-render.
    let textDrag: {
      pointerId: number;
      index: number;
      grabDx: number;
      grabDy: number;
    } | null = null;
    // Dragging a PLACED drawn shape (ellipse, rect or arrow) along
    // the folha — the counterpart of the text-note drag above: the
    // shape's index, the pointer position (image coordinates) where
    // the grab started and the shape's ORIGINAL corners. Moves
    // translate the original corners by the pointer's displacement
    // (clamped by clampShapeDelta so the whole shape stays on the
    // folha), write them into `shapes` and re-render.
    let shapeDrag: {
      pointerId: number;
      index: number;
      startX: number;
      startY: number;
      orig: AnnotShape;
    } | null = null;
    // Resizing the SELECTED drawn shape by one of its handles —
    // the counterpart of the in-app viewer's resize: the handle id
    // grabbed and the shape's ORIGINAL geometry; moves compute the
    // new geometry from the original (via resizedShape) and the
    // whole gesture is ONE undo step (dragStartShapes/pushDragUndo).
    let shapeResize: {
      pointerId: number;
      index: number;
      handle: ShapeHandleId;
      orig: AnnotShape;
    } | null = null;
    const toImageCoords = (e: PointerEvent) => {
      const rect = img.getBoundingClientRect();
      if (!rect.width || !rect.height || !img.naturalWidth) return null;
      return {
        x: ((e.clientX - rect.left) / rect.width) * img.naturalWidth,
        y: ((e.clientY - rect.top) / rect.height) * img.naturalHeight,
      };
    };
    img.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      // A press on the folha takes over from any running fit glide.
      cancelPzTween();
      // Any press on the folha finalizes a note still being typed
      // (preventDefault above keeps the input's blur from doing it).
      commitTextEdit();
      try {
        img.setPointerCapture(e.pointerId);
      } catch {
        // Capture is a nicety; the drag still works inside the image.
      }
      // Resize grab: pressing a HANDLE of the selected shape
      // RESIZES it instead of moving/drawing/panning — checked
      // before every tool branch, so the handles are grabbable with
      // Mover or the shape's own tool active. The tolerance is ~26
      // screen px in image coordinates at the current zoom. (The
      // press above already finalized any note being typed; if that
      // commit shifted the list, the kind check below drops a stale
      // selection instead of resizing the wrong shape.)
      {
        const selShape = selected != null ? shapes[selected] : undefined;
        if (selShape && selShape.kind !== "text") {
          const p = toImageCoords(e);
          const rect = img.getBoundingClientRect();
          const nw = img.naturalWidth || 1350;
          const handle = p
            ? shapeHandleAt(
                selShape,
                p.x,
                p.y,
                rect.width ? (26 * nw) / rect.width : 0,
              )
            : null;
          if (handle && selected != null) {
            dragStartShapes = shapes;
            shapeResize = {
              pointerId: e.pointerId,
              index: selected,
              handle,
              orig: selShape,
            };
            img.classList.add("grabbing");
            return;
          }
        } else if (selShape) {
          selected = null;
        }
      }
      if (tool === "text") {
        // Text tool: pressing an EXISTING note DRAGS it along the
        // folha — the same grab as the Mover tool. Until v38 this
        // press stacked a NEW empty editor on top of the note
        // instead, so right after placing notes (when Texto is
        // still the active tool) grabbing a note visibly did
        // nothing: the operator's "nao arrasta" report. (The press
        // above already finalized any note still being typed, so
        // the hit test sees the final list.) Pressing anywhere
        // else OPENS the note editor at that point — it neither
        // pans nor draws a shape. Editing a note's words stays on
        // the double click.
        const p = toImageCoords(e);
        if (p) {
          const idx = textShapeIndexAt(
            shapes,
            p.x,
            p.y,
            img.naturalWidth || 1350,
          );
          const s = idx >= 0 ? shapes[idx] : undefined;
          if (s) {
            dragStartShapes = shapes;
            selected = null;
            textDrag = {
              pointerId: e.pointerId,
              index: idx,
              grabDx: p.x - s.x1,
              grabDy: p.y - s.y1,
            };
            img.classList.add("grabbing");
            return;
          }
          openTextEdit(p.x, p.y, -1, "");
        }
        return;
      }
      if (tool !== "move" && svg) {
        // Shape tool active. Pressing an EXISTING drawn shape DRAGS
        // it along the folha — the same grab the text notes got in
        // v38, so right after drawing a shape (when its tool is
        // still active — the natural moment to adjust its position)
        // the operator can nudge it instead of redrawing. A press
        // anywhere else DRAWS a new shape.
        const p = toImageCoords(e);
        if (!p) return;
        const idx = shapeIndexAt(
          shapes,
          p.x,
          p.y,
          img.naturalWidth || 1350,
        );
        const s = idx >= 0 ? shapes[idx] : undefined;
        if (s) {
          dragStartShapes = shapes;
          selected = idx;
          shapeDrag = {
            pointerId: e.pointerId,
            index: idx,
            startX: p.x,
            startY: p.y,
            orig: s,
          };
          img.classList.add("grabbing");
          return;
        }
        selected = null;
        draw = { pointerId: e.pointerId };
        draft = {
          kind: tool,
          x1: p.x,
          y1: p.y,
          x2: p.x,
          y2: p.y,
          color: annotColor,
        };
        renderAnnot();
        return;
      }
      if (tool === "move") {
        // Mover tool pressing ON a placed text note drags the NOTE
        // along the folha instead of panning (the press above already
        // finalized any note still being typed, so the hit test sees
        // the final list).
        const p = toImageCoords(e);
        if (p) {
          const idx = textShapeIndexAt(
            shapes,
            p.x,
            p.y,
            img.naturalWidth || 1350,
          );
          const s = idx >= 0 ? shapes[idx] : undefined;
          if (s) {
            dragStartShapes = shapes;
            selected = null;
            textDrag = {
              pointerId: e.pointerId,
              index: idx,
              grabDx: p.x - s.x1,
              grabDy: p.y - s.y1,
            };
            img.classList.add("grabbing");
            return;
          }
          // No note under the pointer: a placed DRAWN shape under
          // it is dragged along the folha instead of panning,
          // exactly like the note above.
          const sIdx = shapeIndexAt(
            shapes,
            p.x,
            p.y,
            img.naturalWidth || 1350,
          );
          const sh = sIdx >= 0 ? shapes[sIdx] : undefined;
          if (sh) {
            dragStartShapes = shapes;
            selected = sIdx;
            shapeDrag = {
              pointerId: e.pointerId,
              index: sIdx,
              startX: p.x,
              startY: p.y,
              orig: sh,
            };
            img.classList.add("grabbing");
            return;
          }
        }
      }
      selected = null;
      renderAnnot();
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        tx: pz.tx,
        ty: pz.ty,
      };
      img.classList.add("grabbing");
    });
    img.addEventListener("pointermove", (e: PointerEvent) => {
      if (shapeResize && e.pointerId === shapeResize.pointerId) {
        // Resizing the selected shape: the dragged handle follows
        // the pointer; the new geometry is computed from the
        // ORIGINAL shape on every move (via resizedShape, clamped
        // to the folha and to a minimum size) and re-rendered.
        const p = toImageCoords(e);
        const cur = shapes[shapeResize.index];
        if (p && cur && cur.kind !== "text") {
          const next = resizedShape(
            shapeResize.orig,
            shapeResize.handle,
            p.x,
            p.y,
            img.naturalWidth || 1350,
            img.naturalHeight || Math.round((img.naturalWidth || 1350) * 0.707),
          );
          if (
            next.x1 !== cur.x1 ||
            next.y1 !== cur.y1 ||
            next.x2 !== cur.x2 ||
            next.y2 !== cur.y2
          ) {
            shapes = shapes.map((s, i) =>
              i === shapeResize?.index ? next : s,
            );
            renderAnnot();
          }
        }
        return;
      }
      if (textDrag && e.pointerId === textDrag.pointerId) {
        // The note's top-left follows the pointer (minus the grab
        // offset), clamped so the whole box stays on the folha.
        const p = toImageCoords(e);
        const cur = shapes[textDrag.index];
        if (p && cur && cur.kind === "text") {
          const pos = clampTextTopLeft(
            cur.text ?? "",
            p.x - textDrag.grabDx,
            p.y - textDrag.grabDy,
            img.naturalWidth || 1350,
            img.naturalHeight || Math.round((img.naturalWidth || 1350) * 0.707),
          );
          if (pos.x !== cur.x1 || pos.y !== cur.y1) {
            shapes = shapes.map((s, i) =>
              i === textDrag?.index
                ? { ...s, x1: pos.x, y1: pos.y, x2: pos.x, y2: pos.y }
                : s,
            );
            renderAnnot();
          }
        }
        return;
      }
      if (shapeDrag && e.pointerId === shapeDrag.pointerId) {
        // The shape's corners follow the pointer's displacement
        // from the grab point, clamped so the whole shape stays on
        // the folha.
        const p = toImageCoords(e);
        const cur = shapes[shapeDrag.index];
        if (p && cur && cur.kind !== "text") {
          const d = clampShapeDelta(
            shapeDrag.orig,
            p.x - shapeDrag.startX,
            p.y - shapeDrag.startY,
            img.naturalWidth || 1350,
            img.naturalHeight || Math.round((img.naturalWidth || 1350) * 0.707),
          );
          const nx1 = shapeDrag.orig.x1 + d.dx;
          const ny1 = shapeDrag.orig.y1 + d.dy;
          const nx2 = shapeDrag.orig.x2 + d.dx;
          const ny2 = shapeDrag.orig.y2 + d.dy;
          if (
            nx1 !== cur.x1 ||
            ny1 !== cur.y1 ||
            nx2 !== cur.x2 ||
            ny2 !== cur.y2
          ) {
            shapes = shapes.map((s, i) =>
              i === shapeDrag?.index
                ? { ...s, x1: nx1, y1: ny1, x2: nx2, y2: ny2 }
                : s,
            );
            renderAnnot();
          }
        }
        return;
      }
      if (draw && e.pointerId === draw.pointerId) {
        const p = toImageCoords(e);
        if (p && draft) {
          draft = { ...draft, x2: p.x, y2: p.y };
          renderAnnot();
        }
        return;
      }
      if (!drag || e.pointerId !== drag.pointerId) return;
      pz = clampPanZoom(
        {
          scale: pz.scale,
          tx: drag.tx + (e.clientX - drag.startX),
          ty: drag.ty + (e.clientY - drag.startY),
        },
        view.clientWidth,
        view.clientHeight,
        img.offsetWidth,
        img.offsetHeight,
        tuningLimits(),
      );
      applyPz();
    });
    const endDrag = (e: PointerEvent) => {
      if (shapeResize && e.pointerId === shapeResize.pointerId) {
        // The shape already sits at its resized geometry — every
        // move wrote it into `shapes`. The whole resize is ONE undo
        // step, and the shape stays selected for another adjust.
        shapeResize = null;
        pushDragUndo();
        renderAnnot();
        img.classList.remove("grabbing");
        return;
      }
      if (textDrag && e.pointerId === textDrag.pointerId) {
        // The note already sits at its dropped position — every move
        // wrote it into `shapes`. The whole drag is ONE undo step.
        textDrag = null;
        pushDragUndo();
        renderAnnot();
        img.classList.remove("grabbing");
        return;
      }
      if (shapeDrag && e.pointerId === shapeDrag.pointerId) {
        // The shape already sits at its dropped position — every
        // move wrote it into `shapes`. The whole drag is ONE undo step.
        shapeDrag = null;
        pushDragUndo();
        renderAnnot();
        img.classList.remove("grabbing");
        return;
      }
      if (draw && e.pointerId === draw.pointerId) {
        draw = null;
        if (draft && shapeIsMeaningful(draft, img.naturalWidth || 1350)) {
          pushUndo();
          shapes = [...shapes, draft];
          // A freshly drawn shape stays selected, handles showing,
          // so its size can be adjusted right away.
          selected = shapes.length - 1;
        }
        draft = null;
        renderAnnot();
        return;
      }
      if (drag && e.pointerId === drag.pointerId) {
        drag = null;
        img.classList.remove("grabbing");
      }
    };
    img.addEventListener("pointerup", endDrag);
    img.addEventListener("pointercancel", endDrag);
    img.addEventListener("dblclick", (e: MouseEvent) => {
      // Double click on a placed note reopens it for editing;
      // anywhere else, in Mover mode, it returns to the fit view.
      if (tool === "move" || tool === "text") {
        const p = toImageCoords(e as PointerEvent);
        if (p) {
          const idx = textShapeIndexAt(
            shapes,
            p.x,
            p.y,
            img.naturalWidth || 1350,
          );
          const s = idx >= 0 ? shapes[idx] : undefined;
          if (s) {
            openTextEdit(s.x1, s.y1, idx, s.text ?? "");
            return;
          }
        }
      }
      if (tool === "move") resetPzSmooth();
    });
  }
  if (btnFit) {
    btnFit.addEventListener("click", () => {
      if (btnIsOff(btnFit)) {
        explainDisabled(REASON_FIT);
        return;
      }
      resetPzSmooth();
    });
  }
  if (btnZoomIn) {
    btnZoomIn.addEventListener("click", () => {
      if (btnIsOff(btnZoomIn)) {
        explainDisabled(reasonZoomMax());
        return;
      }
      zoomByCenter(tuning.zoomStep);
    });
  }
  if (btnZoomOut) {
    btnZoomOut.addEventListener("click", () => {
      if (btnIsOff(btnZoomOut)) {
        explainDisabled(reasonZoomMin());
        return;
      }
      zoomByCenter(1 / tuning.zoomStep);
    });
  }
  // Fit layout triggers: a freshly loaded page always opens whole
  // (fit, centred); a window resize re-fits a view at the fit state
  // and only re-clamps a zoomed one. The image may already be
  // complete when this wiring runs (data: URI written with the
  // document), so run once immediately in that case.
  img.addEventListener("load", () => layoutFit(true));
  win.addEventListener("resize", () => layoutFit(false));
  if (img.complete && img.naturalWidth) layoutFit(true);
  applyPz();

  const setNav = () => {
    // Design 2: Anterior/Próxima nos limites ganham aria-disabled +
    // o motivo no title (nunca o atributo disabled, para o toque
    // poder explicar); durante um carregamento os dois ficam
    // inertes pelo guarda `busy` do go().
    const prevOff = page <= 1;
    const nextOff = total != null && page >= total;
    setBtnOff(btnPrev, busy || prevOff);
    setBtnOff(btnNext, busy || nextOff);
    btnPrev.title = prevOff ? REASON_PREV : "Página anterior";
    btnNext.title = nextOff ? REASON_NEXT : "Próxima página";
    label.textContent = `Página ${page}${total != null ? ` de ${total}` : ""} do caderno`;
    doc.title = `Folha · pág. ${page}`;
  };

  const go = async (delta: number) => {
    if (busy) return;
    const target = page + delta;
    if (target < 1 || (total != null && target > total)) return;
    // Salva as marcações da página atual antes de sair dela — e
    // descarrega a cópia offline pendente dela junto.
    commitTextEdit();
    flushAnnotSave();
    flushOfflineSave();
    shapesByPage.set(page, [...shapes]);
    undoByPage.set(page, [...undoStack]);
    const fromPage = page;
    busy = true;
    if (status) status.textContent = "Carregando a folha…";
    setNav();
    try {
      // preparing: the backfill is still generating this page's image
      // on the server — wait and ask again instead of declaring the
      // folha missing (see FolhaViewer).
      let res = await api.getDocumentPageImage({
        session_id: sessionId,
        document_id: documentId,
        page: target,
      });
      for (let i = 0; i < 60 && res.preparing && !win.closed; i++) {
        if (status) {
          status.textContent = `Preparando a página ${target} no servidor — o caderno já foi lido, gerando a imagem da folha…`;
        }
        await new Promise((r) => setTimeout(r, 5000));
        res = await api.getDocumentPageImage({
          session_id: sessionId,
          document_id: documentId,
          page: target,
        });
      }
      if (win.closed) return;
      if (res.available && res.data_base64) {
        page = target;
        currentImageBase64 = res.data_base64;
        if (res.document_name) currentDocName = res.document_name;
        if (typeof res.page_count === "number") total = res.page_count;
        img.src = `data:image/jpeg;base64,${res.data_base64}`;
        img.alt = `Página ${page} do caderno`;
        resetPz();
        // Restaura as marcações DESTA página (persistência por
        // página) — voltar a uma página traz suas formas de volta.
        cancelTextEdit();
        shapes = [...(shapesByPage.get(page) ?? [])];
        draft = null;
        selected = null;
        undoStack = [...(undoByPage.get(page) ?? [])];
        dragStartShapes = null;
        renderAnnot();
        if (status) status.textContent = "";
        void fromPage;
      } else if (status) {
        status.textContent = `A imagem da página ${target} não está guardada no servidor.`;
      }
    } catch {
      if (!win.closed && status) {
        status.textContent = `Não foi possível carregar a página ${target}. Tente de novo.`;
      }
    } finally {
      busy = false;
      if (!win.closed) setNav();
    }
  };

  btnPrev.addEventListener("click", () => {
    if (page <= 1) {
      explainDisabled(REASON_PREV);
      return;
    }
    void go(-1);
  });
  btnNext.addEventListener("click", () => {
    if (total != null && page >= total) {
      explainDisabled(REASON_NEXT);
      return;
    }
    void go(1);
  });
  btnClose.addEventListener("click", () => {
    commitTextEdit();
    flushAnnotSave();
    flushOfflineSave();
    win.close();
    // A script-opened tab normally closes; if the browser refused,
    // say so inside the folha tab, where the operator is looking.
    window.setTimeout(() => {
      if (!win.closed && status) {
        status.textContent =
          "O navegador não permitiu fechar esta aba automaticamente — feche-a manualmente, no X da aba ou com Ctrl+W.";
      }
    }, 300);
  });
  setNav();
  renderAnnot();
}

export function App() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionIdRef = useRef<number | null>(null);
  const creatingRef = useRef<Promise<{
    sid: number;
    docIds: number[];
  }> | null>(null);
  const resultTopRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const [docs, setDocs] = useState<SessionFile[]>([]);
  const [resumedDocs, setResumedDocs] = useState<ResumedDoc[]>([]);
  const [coverageNote, setCoverageNote] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [continuedNote, setContinuedNote] = useState(false);
  const [processingFile, setProcessingFile] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [questionError, setQuestionError] = useState<string | null>(null);
  // Feedback das consultas rápidas (melhoria 4): tocar numa consulta
  // com o campo do alarme vazio só marcava o botão e parecia morto —
  // agora mostra, junto aos botões, que falta descrever o alarme.
  const [quickHint, setQuickHint] = useState<string | null>(null);
  const [focus, setFocus] = useState<FocusKey | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const analysisRunRef = useRef(0);
  // Findings of completed stages of a document's ONE-TIME reading, keyed by
  // document: if the first reading is interrupted, the next run resumes it
  // at the first unfinished stage instead of re-reading pages already read.
  // Entries are dropped as soon as the reading completes and is saved.
  const readCacheRef = useRef<{
    chunks: Map<string, Map<number, string>>;
    batches: Map<string, Map<number, string>>;
  }>({ chunks: new Map(), batches: new Map() });
  // Findings of the stages of INCOMPLETE readings as saved on the server,
  // keyed by server document id then chunk index. Loaded by
  // continueSession and at the start of every analysis run; used to seed
  // readCacheRef so a reading resumes at its first unread stage even
  // after the app was closed and reopened.
  const serverStagesRef = useRef<Map<number, Map<number, string>>>(
    new Map(),
  );
  // Server ids of resumed documents whose file was re-attached in this
  // opening (same name + page count): the re-attached copy replaces them
  // in the analysis, so they must not also appear as uncovered sources.
  const supersededDocIdsRef = useRef<Set<number>>(new Set());
  const [liveTurns, setLiveTurns] = useState<LiveTurn[]>([]);
  const [viewingId, setViewingId] = useState<number | null>(null);
  // When the operator taps "Conversar" in the history list, the
  // viewing panel opens already scrolled to its chat (impacto 3).
  const [historyChatFocus, setHistoryChatFocus] = useState<number | null>(
    null,
  );
  const historyChatRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (historyChatFocus == null) return;
    if (viewingId !== historyChatFocus) return;
    const t = window.setTimeout(() => {
      historyChatRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
      setHistoryChatFocus(null);
    }, 350);
    return () => window.clearTimeout(t);
  }, [historyChatFocus, viewingId]);
  // Folha viewer route (#/folha?s=…&d=…&p=…): when this tab was opened
  // from a page/folha link inside a diagnosis, the whole app is the
  // viewer for that one folha (see FolhaViewer).
  const [folhaRoute, setFolhaRoute] = useState(() =>
    parseFolhaHash(window.location.hash),
  );
  // True when the viewer route was entered from a diagnosis link
  // inside THIS tab (the blob:-mode open path, or the popup-blocked
  // fallback): the viewer's button then goes BACK to the diagnosis
  // ("Voltar ao diagnóstico") instead of trying window.close() on a
  // tab this tab never opened.
  const [folhaInTab, setFolhaInTab] = useState(false);
  useEffect(() => {
    const onHashChange = () => {
      const next = parseFolhaHash(window.location.hash);
      setFolhaRoute(next);
      if (!next) setFolhaInTab(false);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // Orchestrated entrance (v39 redesign — gsap_animation + motion_design):
  // ONE staged moment when the console mounts, never repeated. The hero
  // leads (the header's corrente rule draws itself across), then the
  // console panels rise in sequence — total stagger under 500 ms,
  // entries decelerate (power3.out), transforms/opacity only.
  // gsap.matchMedia scopes it: with prefers-reduced-motion the timeline
  // never runs and the page is simply there, fully visible; the context
  // reverts cleanly on unmount. Elements are targeted by the .gsap-in
  // marker class only, so async data (history rows, diagnoses) keeps
  // its own CSS mount animations and is never touched by this.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const mm = gsap.matchMedia();
    mm.add("(prefers-reduced-motion: no-preference)", () => {
      const ctx = gsap.context(() => {
        const tl = gsap.timeline({
          defaults: { ease: "power3.out" },
        });
        tl.from(".gsap-rule", {
          scaleX: 0,
          transformOrigin: "left center",
          duration: 0.45,
        }).from(
          ".gsap-in",
          {
            autoAlpha: 0,
            y: 14,
            duration: 0.38,
            stagger: 0.07,
            clearProps: "transform,opacity,visibility",
          },
          "-=0.25",
        );
      }, root);
      return () => ctx.revert();
    });
    return () => mm.revert();
  }, []);

  // Histórico (rodada 3, item 7): busca por alarme/painel/desenho,
  // filtro por estado de saúde e carregamento progressivo além das
  // antigas 50 sessões. A busca é debounced para não consultar o
  // servidor a cada tecla.
  const [historyQueryText, setHistoryQueryText] = useState("");
  const [historySearch, setHistorySearch] = useState("");
  const [historyHealth, setHistoryHealth] = useState<
    | "all"
    | "complete"
    | "reading"
    | "failed"
    | "partial"
    | "pending"
    | "duplicate"
    | "empty"
  >("all");
  useEffect(() => {
    const t = window.setTimeout(
      () => setHistorySearch(historyQueryText.trim()),
      350,
    );
    return () => window.clearTimeout(t);
  }, [historyQueryText]);
  const HISTORY_PAGE_SIZE = 20;
  const sessionsQuery = useInfiniteQuery({
    queryKey: ["listSessions", historySearch, historyHealth],
    queryFn: ({ pageParam }) =>
      api.listSessions({
        limit: HISTORY_PAGE_SIZE,
        offset: pageParam,
        query: historySearch,
        health: historyHealth,
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_offset ?? undefined) : undefined,
  });
  const historySessions =
    sessionsQuery.data?.pages.flatMap((pg) => pg.sessions) ?? [];
  const historyTotal = sessionsQuery.data?.pages[0]?.total ?? 0;
  const historyFiltering = historySearch.length > 0 || historyHealth !== "all";

  const viewingQuery = useQuery({
    queryKey: ["getSession", viewingId],
    queryFn: () => api.getSession({ session_id: viewingId ?? 0 }),
    enabled: viewingId != null,
  });

  // Saved readings of the session open in the history: they carry the
  // FL → page mapping that makes FL-only citations in its (already
  // saved) diagnoses linkable to the right folha.
  const viewingReadingsQuery = useQuery({
    queryKey: ["getDocumentReadings", viewingId],
    queryFn: () => api.getDocumentReadings({ session_id: viewingId ?? 0 }),
    enabled: viewingId != null,
  });

  // Background conversion+reading state of the live session's documents,
  // as kept on the server. It polls itself while any job is active —
  // including jobs started in a previous opening of the app — so the
  // panel shows the reading advancing (or finished) on its own.
  const jobsQuery = useQuery({
    queryKey: ["getReadingJobs", sessionId],
    queryFn: () => api.getReadingJobs({ session_id: sessionId ?? 0 }),
    enabled: sessionId != null,
    refetchInterval: (query) => {
      const list = query.state.data?.documents ?? [];
      return list.some(
        (d) =>
          d.job_status === "queued" ||
          d.job_status === "running" ||
          d.images_job_status === "queued" ||
          d.images_job_status === "running",
      )
        ? 4000
        : false;
    },
  });
  const jobByDoc = new Map<number, ReadingJobInfo>(
    (jobsQuery.data?.documents ?? []).map((d) => [d.document_id, d]),
  );

  // When the background pipeline finishes a reading while this page is
  // open, pull the saved blocks into the panel state so the drawing flips
  // to "Leitura salva" without any further action from the operator.
  const syncingReadingsRef = useRef(false);
  useEffect(() => {
    if (sessionId == null || !jobsQuery.data) return;
    const allDocs: { serverId: number | null; readingBlocks: string[] | null }[] =
      [...docs, ...resumedDocs];
    const pending = jobsQuery.data.documents.some(
      (j) =>
        j.has_reading &&
        allDocs.some(
          (d) => d.serverId === j.document_id && d.readingBlocks == null,
        ),
    );
    if (!pending || syncingReadingsRef.current) return;
    syncingReadingsRef.current = true;
    void (async () => {
      try {
        const saved = await api.getDocumentReadings({
          session_id: sessionId,
        });
        const byDoc = new Map(
          saved.readings.map((r) => [r.document_id, r.blocks]),
        );
        setDocs((prev) =>
          prev.map((d) =>
            d.serverId != null &&
            d.readingBlocks == null &&
            byDoc.has(d.serverId)
              ? { ...d, readingBlocks: byDoc.get(d.serverId) ?? null }
              : d,
          ),
        );
        setResumedDocs((prev) =>
          prev.map((d) =>
            d.readingBlocks == null && byDoc.has(d.serverId)
              ? { ...d, readingBlocks: byDoc.get(d.serverId) ?? null }
              : d,
          ),
        );
      } catch {
        // The next poll — or the next analysis run — syncs again.
      } finally {
        syncingReadingsRef.current = false;
      }
    })();
  }, [jobsQuery.data, docs, resumedDocs, sessionId]);

  // A drawing whose reading is saved but whose folha page images are
  // still missing (browser-driven reading, or server conversion was
  // down while it read — the 2026-12-21 UNIFILAR GERADORES report:
  // "já foi lido uma vez" but every folha link failed) gets its
  // page-image backfill started from the LIVE session too, not only
  // when the session is reopened from the history. Once per document
  // per opening; the server side is idempotent and also starts it on
  // reading completion and on folha open.
  const backfillKickedRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (sessionId == null || !jobsQuery.data) return;
    for (const d of jobsQuery.data.documents) {
      if (
        d.has_file &&
        d.has_reading &&
        !d.non_blocking &&
        d.images_saved < d.total_pages &&
        d.images_job_status !== "queued" &&
        d.images_job_status !== "running" &&
        !backfillKickedRef.current.has(d.document_id)
      ) {
        backfillKickedRef.current.add(d.document_id);
        void api
          .startPageImageBackfill({
            session_id: sessionId,
            document_id: d.document_id,
          })
          .then(() =>
            queryClient.invalidateQueries({
              queryKey: ["getReadingJobs", sessionId],
            }),
          )
          .catch(() => {});
      }
    }
  }, [jobsQuery.data, sessionId, queryClient]);

  function retryBackgroundReading(documentId: number) {
    if (sessionId == null) return;
    const sid = sessionId;
    void api
      .startDocumentReading({
        session_id: sid,
        document_id: documentId,
        restart: true,
      })
      .then(() =>
        queryClient.invalidateQueries({
          queryKey: ["getReadingJobs", sid],
        }),
      )
      .catch(() => {
        // The panel keeps showing the failure; the button stays available.
      });
  }

  // Read-once analysis: every drawing of the session that still has no
  // saved reading is read ONCE here (inventory mode, staged — one
  // extractPages call per group of PAGES_PER_CALL pages, batch
  // consolidation for large cadernos), the reading is saved on the server,
  // and the diagnosis is then produced by a single text-only
  // finalizeDiagnosis call over the saved readings of ALL the session's
  // drawings. Later questions skip the reading entirely. Every stage
  // retries automatically with backoff; a 2-page stage that keeps failing
  // is split into single-page calls (the smallest, fastest call there is);
  // completed stages are cached per document so an interrupted first
  // reading resumes at the first unfinished stage; and before retrying a
  // call that SAVES the turn, the session is checked so a turn already
  // saved by a lost response is never duplicated.
  async function runAnalysis(
    sid: number,
    q: string,
    activeFocus: FocusKey | null,
  ) {
    const runId = ++analysisRunRef.current;
    const stillCurrent = () => analysisRunRef.current === runId;
    const runStartedAt = Date.now();
    setAnalyzing(true);
    setAnalyzeError(null);
    setCoverageNote(null);

    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Runs one stage with automatic retries and backoff between attempts.
    async function tryStage<T>(
      fn: () => Promise<T>,
      onRetry?: () => void,
    ): Promise<T> {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt++) {
        if (!stillCurrent()) {
          throw lastError ?? new Error("Análise substituída por uma nova.");
        }
        try {
          return await fn();
        } catch (e) {
          lastError = e;
          if (attempt < STAGE_ATTEMPTS - 1) {
            onRetry?.();
            await wait(RETRY_BACKOFF_MS[attempt] ?? 5000);
          }
        }
      }
      throw lastError ?? new Error("A etapa de leitura falhou.");
    }

    // If a turn-saving call actually saved the turn but its response was
    // lost (e.g. the connection dropped after the save), recover that turn
    // instead of saving a duplicate on the retry.
    async function findSavedTurn(): Promise<{
      turn_id: number;
      markdown: string;
      created_at: string;
    } | null> {
      try {
        const s = await api.getSession({ session_id: sid });
        const match = [...s.turns]
          .reverse()
          .find(
            (t) =>
              t.question === q &&
              new Date(t.created_at).getTime() >= runStartedAt - 5000,
          );
        return match
          ? {
              turn_id: match.id,
              markdown: match.markdown,
              created_at: match.created_at,
            }
          : null;
      } catch {
        return null;
      }
    }

    async function callSavingTurn(
      fn: () => Promise<{
        turn_id: number;
        markdown: string;
        created_at: string;
      }>,
    ): Promise<{ turn_id: number; markdown: string; created_at: string }> {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!stillCurrent()) {
          throw lastError ?? new Error("Análise substituída por uma nova.");
        }
        try {
          return await fn();
        } catch (e) {
          lastError = e;
          const saved = await findSavedTurn();
          if (saved) return saved;
          if (attempt === 0) {
            setProgress("A etapa final demorou; tentando concluir de novo…");
            await wait(3000);
          }
        }
      }
      throw lastError ?? new Error("Não foi possível concluir o diagnóstico.");
    }

    type PageImageArg = {
      dataBase64: string;
      mimeType: string;
      caption: string;
    };

    // Reads one group of pages in the given mode. First the whole group
    // with retries; if the group keeps failing, falls back to one page at
    // a time.
    async function extractChunk(
      pages: PageImageArg[],
      documentId: number | null,
      chunkIndex: number,
      chunkCount: number,
      from: number,
      totalPages: number,
      mode: "question" | "inventory",
      questionText: string,
      focusVal: FocusKey | null,
      docLabel: string,
    ): Promise<string> {
      const baseArgs = {
        session_id: sid,
        // Inventory stages store their page images durably on the
        // server (extractPages), so the folha viewer serves them
        // later without re-rendering — see the server handler.
        ...(documentId != null ? { document_id: documentId } : {}),
        question: questionText,
        focus: focusVal,
        mode,
        chunk_index: chunkIndex,
        chunk_count: chunkCount,
        total_pages: totalPages,
      };
      try {
        const r = await tryStage(
          () =>
            api.extractPages({
              ...baseArgs,
              page_from: from,
              page_to: from + pages.length - 1,
              images: pages,
            }),
          () =>
            setProgress(
              `A leitura das páginas ${from}–${from + pages.length - 1} de ${docLabel} demorou; tentando de novo…`,
            ),
        );
        return r.findings;
      } catch (e) {
        if (pages.length < 2 || !stillCurrent()) throw e;
      }
      const parts: string[] = [];
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (!page) continue;
        setProgress(
          `Lendo a página ${from + i} de ${totalPages} de ${docLabel} separadamente…`,
        );
        const r = await tryStage(
          () =>
            api.extractPages({
              ...baseArgs,
              page_from: from + i,
              page_to: from + i,
              images: [page],
            }),
          () =>
            setProgress(
              `A leitura da página ${from + i} de ${docLabel} demorou; tentando de novo…`,
            ),
        );
        parts.push(r.findings);
        if (!stillCurrent()) throw new Error("Análise substituída por uma nova.");
      }
      return parts.join("\n");
    }

    // Consolidates findings blocks in batches of FINDINGS_PER_BATCH (one
    // small text-only call per batch), with per-key caching so an
    // interrupted run resumes the consolidation where it stopped. Shared
    // by the per-document inventory integration and the final
    // pre-diagnosis integration across documents.
    async function integrateBlocks(
      blocks: string[],
      mode: "question" | "inventory",
      questionText: string,
      focusVal: FocusKey | null,
      cacheKey: string,
      progressLabel: string,
    ): Promise<string[]> {
      const batches: string[][] = [];
      for (let i = 0; i < blocks.length; i += FINDINGS_PER_BATCH) {
        batches.push(blocks.slice(i, i + FINDINGS_PER_BATCH));
      }
      const existingCache = readCacheRef.current.batches.get(cacheKey);
      const batchCache = existingCache ?? new Map<number, string>();
      if (!existingCache) readCacheRef.current.batches.set(cacheKey, batchCache);
      // Batches are independent text-only calls: run a few at a time.
      const summaries: (string | null)[] = batches.map(() => null);
      let batchesDone = 0;
      await runPool(batches, INTEGRATE_CONCURRENCY, async (batch, b) => {
        const cachedBatch = batchCache.get(b);
        if (cachedBatch != null) {
          summaries[b] = cachedBatch;
          batchesDone += 1;
          return;
        }
        setProgress(
          batches.length > 1
            ? `${progressLabel} (lote ${b + 1} de ${batches.length})…`
            : `${progressLabel}…`,
        );
        const r = await tryStage(
          () =>
            api.integrateFindings({
              session_id: sid,
              question: questionText,
              focus: focusVal,
              mode,
              batch_index: b,
              batch_count: batches.length,
              partials: batch,
            }),
          () =>
            setProgress(
              `A consolidação do lote ${b + 1} demorou; tentando de novo…`,
            ),
        );
        if (!stillCurrent()) throw new Error("Análise substituída por uma nova.");
        const entry = `${
          mode === "inventory"
            ? `--- Inventário consolidado — lote ${b + 1} de ${batches.length} ---`
            : `--- Constatações consolidadas — lote ${b + 1} de ${batches.length} ---`
        }\n${r.findings}`;
        batchCache.set(b, entry);
        summaries[b] = entry;
        batchesDone += 1;
        if (batches.length > 1) {
          setProgress(
            `${progressLabel}: ${batchesDone} de ${batches.length} lotes consolidados…`,
          );
        }
      });
      return summaries.filter((s): s is string => s != null);
    }

    // The ONE-TIME full reading of a document: inventory extraction over
    // all its pages (PAGES_PER_CALL per call), batch consolidation when
    // the caderno is large. Returns the findings blocks that are then
    // saved on the server and reused by every later question.
    //
    // Stages run READ_CONCURRENCY at a time (they are independent calls),
    // and each finished stage is saved on the server immediately
    // (saveReadingStage) in addition to the in-memory cache: if this
    // reading is interrupted — tab closed, connection lost, app reopened
    // another day — the next attempt seeds its cache from the server and
    // resumes at the first unread stage instead of starting over.
    async function readDocument(
      docKey: string,
      serverId: number | null,
      name: string,
      pages: PageImageArg[],
    ): Promise<string[]> {
      const chunks: PageImageArg[][] = [];
      for (let i = 0; i < pages.length; i += PAGES_PER_CALL) {
        chunks.push(pages.slice(i, i + PAGES_PER_CALL));
      }
      const existingCache = readCacheRef.current.chunks.get(docKey);
      const chunkCache = existingCache ?? new Map<number, string>();
      if (!existingCache) readCacheRef.current.chunks.set(docKey, chunkCache);
      const blocks: (string | null)[] = chunks.map(() => null);
      let pagesRead = 0;
      const reportProgress = () => {
        setProgress(
          chunks.length > 1
            ? `Lendo “${name}”: ${pagesRead} de ${pages.length} páginas já lidas (leitura única — cada etapa fica salva no servidor)…`
            : pages.length === 1
              ? `Lendo a página de “${name}” — leitura única, fica salva…`
              : `Lendo as ${pages.length} páginas de “${name}” — leitura única, fica salva…`,
        );
      };
      reportProgress();
      await runPool(chunks, READ_CONCURRENCY, async (chunk, c) => {
        const from = c * PAGES_PER_CALL + 1;
        const to = from + chunk.length - 1;
        const cached = chunkCache.get(c);
        if (cached != null) {
          blocks[c] = cached;
          pagesRead += chunk.length;
          reportProgress();
          return;
        }
        const findings = await extractChunk(
          chunk,
          serverId,
          c,
          chunks.length,
          from,
          pages.length,
          "inventory",
          INVENTORY_QUESTION,
          null,
          `“${name}”`,
        );
        if (!stillCurrent()) throw new Error("Análise substituída por uma nova.");
        const entry = `--- Páginas ${from} a ${to} ---\n${findings}`;
        chunkCache.set(c, entry);
        blocks[c] = entry;
        pagesRead += chunk.length;
        reportProgress();
        if (serverId != null) {
          // Persist the stage NOW, not at the end of the reading: an
          // interruption after this point must not lose this stage. A
          // failed save is not fatal — the in-memory cache still covers
          // this opening of the app.
          try {
            await api.saveReadingStage({
              session_id: sid,
              document_id: serverId,
              chunk_index: c,
              findings,
            });
          } catch {
            // See above: persistence is best-effort per stage.
          }
        }
      });
      const orderedBlocks = blocks.filter((b): b is string => b != null);
      let docBlocks = orderedBlocks;
      if (docBlocks.length > MAX_FINAL_BLOCKS) {
        docBlocks = await integrateBlocks(
          docBlocks,
          "inventory",
          INVENTORY_QUESTION,
          null,
          `${docKey}:inv`,
          `Consolidando o inventário de “${name}”`,
        );
      }
      readCacheRef.current.chunks.delete(docKey);
      readCacheRef.current.batches.delete(`${docKey}:inv`);
      return docBlocks;
    }

    // Waits for the SERVER-SIDE background reading of a document — the
    // one started when its file was attached: conversion and reading run
    // there, so this loop only polls the saved state (and, as a booster,
    // drives a stage itself now and then; the server leases each stage
    // to one driver at a time, so boosting never duplicates work). The
    // operator does not need to stay: if this page closes, the reading
    // still finishes on the server and the next question finds it saved.
    async function waitForBackgroundReading(
      serverId: number,
      name: string,
      totalPages: number,
    ): Promise<string[]> {
      try {
        await api.startDocumentReading({
          session_id: sid,
          document_id: serverId,
          restart: false,
        });
      } catch {
        // No job could be started from here; the polls below still
        // reflect the real state, and a later question can start it.
      }
      const deadline = Date.now() + 20 * 60 * 1000;
      let lastPages = -1;
      let tick = 0;
      while (Date.now() < deadline) {
        if (!stillCurrent()) {
          throw new Error("Análise substituída por uma nova.");
        }
        tick += 1;
        if (tick % 3 === 1) {
          void api.processReadingJobs({}).catch(() => {});
        }
        await wait(4000);
        if (!stillCurrent()) {
          throw new Error("Análise substituída por uma nova.");
        }
        const saved = await api
          .getDocumentReadings({ session_id: sid })
          .catch(() => null);
        if (saved) {
          const entry = saved.readings.find(
            (r) => r.document_id === serverId,
          );
          if (entry) return entry.blocks;
          const stageChunks = new Set(
            saved.stages
              .filter((s) => s.document_id === serverId)
              .map((s) => s.chunk_index),
          );
          const pagesRead = [...stageChunks].reduce(
            (acc, ci) =>
              acc +
              Math.max(
                0,
                Math.min(PAGES_PER_CALL, totalPages - ci * PAGES_PER_CALL),
              ),
            0,
          );
          if (pagesRead !== lastPages) {
            lastPages = pagesRead;
            setProgress(
              `Lendo “${name}” no servidor, em segundo plano: ${pagesRead} de ${totalPages} páginas já lidas — pode sair da página, a leitura continua…`,
            );
          }
        }
        const jobs = await api
          .getReadingJobs({ session_id: sid })
          .catch(() => null);
        const info = jobs?.documents.find(
          (d) => d.document_id === serverId,
        );
        if (info?.job_status === "failed") {
          // A background failure, thrown as its own class: the banner
          // shows the reading's own message, never a "failed analysis"
          // (see BackgroundReadingError).
          throw new BackgroundReadingError(
            info.job_error ??
              "A leitura em segundo plano falhou. Toque em “Tentar a leitura de novo”, no painel do desenho, para continuar de onde ela parou.",
          );
        }
      }
      throw new BackgroundReadingError(
        "A leitura em segundo plano está demorando além do esperado. Ela CONTINUA no servidor mesmo sem esta página — não é preciso tocar em nada: volte em alguns minutos e a leitura já estará salva; aí o diagnóstico sai na hora, sem reler o caderno.",
      );
    }

    // Accepts a saved diagnosis turn as this run's result: appends it
    // to the live list, clears the question and refreshes the duplicate
    // flags. Used by the normal success path AND by the catch below
    // when a turn whose response was lost in transport is recovered
    // from the session — the operator sees the diagnosis, not an error.
    function acceptTurn(data: {
      turn_id: number;
      markdown: string;
      created_at: string;
    }) {
      setLiveTurns((prev) => [
        ...prev,
        {
          id: data.turn_id,
          question: q,
          focus: activeFocus,
          markdown: data.markdown,
          created_at: data.created_at,
          superseded_by: null,
          pre_label_standard: false,
        },
      ]);
      setQuestion("");
      setFocus(null);
      setAnalyzeError(null);
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
      // Regra de duplicados: o diagnóstico recém-salvo pode ter tornado
      // um anterior, da mesma falha, um duplicado. As marcas são
      // calculadas no servidor (getSession); busca e aplica sem bloquear
      // a tela — se a busca falhar, as marcas aparecem na próxima
      // abertura da sessão pelo histórico.
      void api
        .getSession({ session_id: sid })
        .then((s) => {
          if (!stillCurrent()) return;
          const flags = new Map(s.turns.map((t) => [t.id, t.superseded_by]));
          setLiveTurns((prev) =>
            prev.map((t) => ({
              ...t,
              superseded_by: flags.get(t.id) ?? t.superseded_by,
            })),
          );
        })
        .catch(() => {});
      requestAnimationFrame(() => {
        resultTopRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
    }

    try {
      // Before anything else, sync with the server: it may hold complete
      // readings this opening does not know about (saved by a previous
      // opening of this same session) and the saved stages of readings
      // still in progress. Both are applied below — complete readings are
      // used directly; stages seed the per-document chunk cache so a
      // resumed reading continues at its first unread stage.
      const localDocs = docs;
      const resumed = resumedDocs.filter(
        (d) => !supersededDocIdsRef.current.has(d.serverId),
      );
      if (
        localDocs.some((d) => d.readingBlocks == null) ||
        resumed.some((d) => d.readingBlocks == null)
      ) {
        try {
          const saved = await api.getDocumentReadings({ session_id: sid });
          if (!stillCurrent()) return;
          const savedStages = new Map<number, Map<number, string>>();
          for (const s of saved.stages) {
            let byChunk = savedStages.get(s.document_id);
            if (!byChunk) {
              byChunk = new Map();
              savedStages.set(s.document_id, byChunk);
            }
            byChunk.set(s.chunk_index, s.findings);
          }
          serverStagesRef.current = savedStages;
          for (const r of saved.readings) {
            const local = localDocs.find((d) => d.serverId === r.document_id);
            if (local && local.readingBlocks == null) {
              local.readingBlocks = r.blocks;
              setDocs((prev) =>
                prev.map((d) =>
                  d.uid === local.uid
                    ? { ...d, readingBlocks: r.blocks }
                    : d,
                ),
              );
            }
            const res = resumed.find((d) => d.serverId === r.document_id);
            if (res && res.readingBlocks == null) {
              res.readingBlocks = r.blocks;
            }
          }
          // Seed the chunk caches of documents that still need reading
          // from their server-saved stages (raw findings → wrapped
          // entries, exactly as readDocument builds them).
          const seedStages = (serverId: number | null, total: number) => {
            if (serverId == null) return;
            const byChunk = savedStages.get(serverId);
            if (!byChunk || byChunk.size === 0) return;
            const key = `doc-${serverId}`;
            let cache = readCacheRef.current.chunks.get(key);
            if (!cache) {
              cache = new Map();
              readCacheRef.current.chunks.set(key, cache);
            }
            for (const [chunkIndex, findings] of byChunk) {
              if (cache.has(chunkIndex)) continue;
              const from = chunkIndex * PAGES_PER_CALL + 1;
              const to = Math.min(from + PAGES_PER_CALL - 1, total);
              cache.set(
                chunkIndex,
                `--- Páginas ${from} a ${to} ---\n${findings}`,
              );
            }
          };
          for (const d of localDocs) seedStages(d.serverId, d.pageCount);
          for (const d of resumed) seedStages(d.serverId, d.pageCount);
        } catch {
          // Without the sync the run still works from whatever this
          // opening already holds in memory.
        }
      }

      // Fresh background state for this run: which drawings the server
      // can convert+read on its own (file bytes stored there).
      let bgByDoc = new Map<number, ReadingJobInfo>();
      try {
        const jobs = await api.getReadingJobs({ session_id: sid });
        bgByDoc = new Map(jobs.documents.map((d) => [d.document_id, d]));
      } catch {
        // Without the job state, drawings fall back to the in-page flow
        // (locally attached ones still know their own upload state).
      }

      // Every drawing of the session, with its saved reading when one
      // exists and its in-memory pages when it still needs its one-time
      // reading.
      type Source = {
        key: string;
        name: string;
        pageCount: number;
        blocks: string[] | null;
        pages: PageImageArg[] | null;
        serverId: number | null;
        localUid: number | null;
        canBackground: boolean;
      };
      // A duplicate (by content) of an already-complete caderno never
      // enters the consultation: it is not waited on, not read, and not
      // counted in the coverage — the complete copy already covers it.
      const isNonBlockingDuplicate = (serverId: number | null) =>
        serverId != null &&
        (bgByDoc.get(serverId)?.non_blocking ?? false);
      const sources: Source[] = [
        ...localDocs
          .filter((d) => !isNonBlockingDuplicate(d.serverId))
          .map((d) => ({
          key: `doc-${d.serverId ?? `local-${d.uid}`}`,
          name: d.name,
          pageCount: d.pageCount,
          blocks: d.readingBlocks,
          pages: d.pages.map((p) => ({
            dataBase64: p.dataBase64,
            mimeType: p.mimeType as string,
            caption: p.caption,
          })),
          serverId: d.serverId,
          localUid: d.uid,
          canBackground:
            d.serverFile ||
            (d.serverId != null &&
              (bgByDoc.get(d.serverId)?.has_file ?? false)),
        })),
        ...resumed
          .filter((d) => !isNonBlockingDuplicate(d.serverId))
          .map((d) => ({
            key: `doc-${d.serverId}`,
          name: d.name,
          pageCount: d.pageCount,
          blocks: d.readingBlocks,
          pages: null,
          serverId: d.serverId,
          localUid: null,
          canBackground:
            d.serverFile || (bgByDoc.get(d.serverId)?.has_file ?? false),
        })),
      ];

      let readAny = false;
      const missingNames: string[] = [];
      for (const src of sources) {
        if (src.blocks != null) continue;
        if (src.canBackground && src.serverId != null) {
          // The server holds this drawing's bytes: its conversion and
          // reading run in the background there — just wait for the
          // saved reading (it finishes even if this page is closed).
          const blocks = await waitForBackgroundReading(
            src.serverId,
            src.name,
            src.pageCount,
          );
          if (!stillCurrent()) return;
          readAny = true;
          src.blocks = blocks;
          if (src.localUid != null) {
            const uid = src.localUid;
            setDocs((prev) =>
              prev.map((d) =>
                d.uid === uid ? { ...d, readingBlocks: blocks } : d,
              ),
            );
          }
          continue;
        }
        if (src.pages == null || src.pages.length === 0) {
          // A resumed drawing with no saved reading, no file on the
          // server and no file attached in this opening cannot be read —
          // it stays out of this consultation and the operator is told
          // (coverageNote below).
          missingNames.push(src.name);
          continue;
        }
        const blocks = await readDocument(
          src.key,
          src.serverId,
          src.name,
          src.pages,
        );
        if (!stillCurrent()) return;
        readAny = true;
        src.blocks = blocks;
        if (src.localUid != null) {
          const uid = src.localUid;
          setDocs((prev) =>
            prev.map((d) =>
              d.uid === uid ? { ...d, readingBlocks: blocks } : d,
            ),
          );
        }
        if (src.serverId != null) {
          const serverId = src.serverId;
          setProgress(
            `Salvando a leitura de “${src.name}” — as próximas consultas a reutilizam, sem reler o desenho…`,
          );
          try {
            await tryStage(() =>
              api.saveDocumentReading({
                session_id: sid,
                document_id: serverId,
                total_pages: src.pageCount,
                blocks,
              }),
            );
          } catch {
            // The reading stays valid for this opening of the session (it
            // is in memory); it just was not persisted for future
            // reopenings.
          }
        }
      }
      if (missingNames.length > 0) {
        setCoverageNote(
          missingNames.length === 1
            ? `O desenho “${missingNames[0]}” não tem leitura salva e não está anexado nesta abertura da sessão — ficou fora desta consulta. Anexe o arquivo novamente para incluí-lo.`
            : `Os desenhos ${missingNames.map((n) => `“${n}”`).join(", ")} não têm leitura salva e não estão anexados nesta abertura da sessão — ficaram fora desta consulta. Anexe os arquivos novamente para incluí-los.`,
        );
      }

      const covered = sources.filter((s) => s.blocks != null);
      const allBlocks = covered.flatMap((s) => s.blocks ?? []);
      const coveredPages = covered.reduce((acc, s) => acc + s.pageCount, 0);

      let data: { turn_id: number; markdown: string; created_at: string };
      if (allBlocks.length === 0) {
        setProgress("Consultando o especialista…");
        data = await callSavingTurn(() =>
          api.analyzeFault({
            session_id: sid,
            question: q,
            focus: activeFocus,
          }),
        );
      } else {
        // Many documents together can still exceed the final call's block
        // ceiling: consolidate across documents first (question mode).
        let finalPartials = allBlocks;
        if (finalPartials.length > MAX_FINAL_BLOCKS) {
          const finalKey = `final:${sid}:${q}:${activeFocus ?? ""}`;
          finalPartials = await integrateBlocks(
            finalPartials,
            "question",
            q,
            activeFocus,
            finalKey,
            "Consolidando as constatações de todos os desenhos",
          );
          readCacheRef.current.batches.delete(finalKey);
          if (!stillCurrent()) return;
        }
        setProgress(
          readAny
            ? "Integrando a leitura e montando o diagnóstico final…"
            : `Desenhos já lidos — reutilizando a leitura salva (${coveredPages} páginas) e montando o diagnóstico…`,
        );
        data = await callSavingTurn(() =>
          api.finalizeDiagnosis({
            session_id: sid,
            question: q,
            focus: activeFocus,
            total_pages: coveredPages,
            partials: finalPartials,
          }),
        );
      }
      if (!stillCurrent()) return;
      acceptTurn(data);
    } catch (error) {
      if (stillCurrent()) {
        // Unconfirmed-result / transport failure: the turn-saving call
        // may have completed on the server while its answer was lost —
        // the 2026-12-09 07:41 banner announced a "failed" analysis
        // whose result the app simply had not confirmed. Give the save
        // a moment and check the session once more: if the diagnosis
        // is there, show IT, not an error.
        if (isUnconfirmedResultError(error) || isTransportError(error)) {
          await wait(2000);
          const saved = stillCurrent() ? await findSavedTurn() : null;
          if (saved && stillCurrent()) {
            acceptTurn(saved);
            return;
          }
        }
        const hasSavedProgress =
          [...readCacheRef.current.chunks.values()].some((m) => m.size > 0) ||
          docs.some((d) => d.readingBlocks != null) ||
          resumedDocs.some((d) => d.readingBlocks != null);
        setAnalyzeError(friendlyAnalyzeError(error, hasSavedProgress));
      }
    } finally {
      if (stillCurrent()) {
        setAnalyzing(false);
        setProgress(null);
      }
    }
  }

  // Melhoria 7 da auditoria: excluir uma sessão apaga os diagnósticos, a
  // conversa e os arquivos guardados dela — a lixeira do histórico agora
  // pede confirmação na própria linha antes de apagar qualquer coisa.
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(
    null,
  );

  const deleteMut = useMutation({
    mutationFn: async (id: number) =>
      await api.deleteSession({ session_id: id }),
    onSuccess: (_data, id) => {
      setConfirmDeleteId(null);
      if (viewingId === id) setViewingId(null);
      if (sessionIdRef.current === id) resetSession();
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
    },
    onError: (error) => {
      setFileError(`Não foi possível excluir a sessão: ${error.message}`);
    },
  });

  // Regra de duplicados (2026-12-09): excluir UM diagnóstico antigo
  // quando a mesma falha já tem um diagnóstico mais recente e completo
  // na mesma sessão — o mais recente fica. O servidor reverifica a
  // regra antes de apagar qualquer coisa; aqui só removemos o cartão
  // da lista ao vivo e invalidamos as consultas da sessão/histórico.
  const deleteTurnMut = useMutation({
    mutationFn: async (v: { session_id: number; turn_id: number }) =>
      await api.deleteTurn(v),
    onSuccess: (_data, v) => {
      setLiveTurns((prev) => prev.filter((t) => t.id !== v.turn_id));
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
      queryClient.invalidateQueries({
        queryKey: ["getSession", v.session_id],
      });
    },
    onError: (error) => {
      setFileError(
        `Não foi possível excluir o diagnóstico duplicado: ${error.message}`,
      );
    },
  });

  // Remoção guiada de documento duplicado (rodada 1): só aparece para
  // documento classificado pelo servidor como duplicado removível
  // (conteúdo idêntico a um caderno completo da mesma sessão), sempre
  // atrás de confirmação explícita na tela. O servidor reverifica a
  // regra antes de apagar; o desenho completo nunca é tocado.
  const deleteDuplicateDocMut = useMutation({
    mutationFn: async (v: { session_id: number; document_id: number }) =>
      await api.deleteDuplicateDocument(v),
    onSuccess: (_data, v) => {
      setResumedDocs((prev) =>
        prev.filter((d) => d.serverId !== v.document_id),
      );
      setDocs((prev) => prev.filter((d) => d.serverId !== v.document_id));
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
      queryClient.invalidateQueries({
        queryKey: ["getSession", v.session_id],
      });
      queryClient.invalidateQueries({
        queryKey: ["getReadingJobs", v.session_id],
      });
    },
    onError: (error) => {
      setFileError(
        `Não foi possível remover o desenho duplicado: ${error.message}`,
      );
    },
  });

  function resetSession() {
    analysisRunRef.current += 1;
    readCacheRef.current = { chunks: new Map(), batches: new Map() };
    serverStagesRef.current = new Map();
    supersededDocIdsRef.current = new Set();
    setAnalyzing(false);
    setProgress(null);
    sessionIdRef.current = null;
    creatingRef.current = null;
    setSessionId(null);
    setDocs([]);
    setResumedDocs([]);
    setCoverageNote(null);
    setLiveTurns([]);
    setContinuedNote(false);
    setFocus(null);
    setAnalyzeError(null);
    setFileError(null);
  }

  async function ensureSession(
    initialDocs: { name: string; kind: "pdf" | "image"; pageCount: number }[],
  ): Promise<{ sid: number; docIds: number[] }> {
    if (sessionIdRef.current != null) {
      return { sid: sessionIdRef.current, docIds: [] };
    }
    if (!creatingRef.current) {
      creatingRef.current = api
        .createSession({ documents: initialDocs })
        .then((r) => {
          sessionIdRef.current = r.session_id;
          setSessionId(r.session_id);
          return { sid: r.session_id, docIds: r.document_ids };
        })
        .catch((e: unknown) => {
          creatingRef.current = null;
          throw e;
        });
    }
    return creatingRef.current;
  }

  // Attaching a file does two things: (1) CONVERSION in the browser — the
  // file becomes page images for display and for the in-page fallback
  // flow — and registration on the server; (2) the file's BYTES are
  // uploaded to the server and its background conversion+reading job is
  // started, so from this point on the SERVER converts and reads the
  // drawing even if the operator leaves the page. If the byte upload
  // fails, the drawing simply keeps the in-page flow (reading at the
  // first question, in this page), exactly as before.
  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setFileError(null);
    const pairs: { file: File; processed: ProcessedFile }[] = [];
    for (const file of Array.from(files)) {
      if (!isSupportedFile(file)) {
        setFileError(
          `“${file.name}” não é suportado. Envie PDF, JPG ou PNG.`,
        );
        continue;
      }
      setProcessingFile(`Convertendo páginas de ${file.name}…`);
      try {
        const processed = await processFile(file, (page, total) =>
          setProcessingFile(
            total > 1
              ? `Convertendo páginas de ${file.name} — página ${page} de ${total}…`
              : `Convertendo páginas de ${file.name}…`,
          ),
        );
        pairs.push({ file, processed });
      } catch (e) {
        setFileError(describeFileError(e, file.name));
      }
    }
    setProcessingFile(null);
    if (pairs.length === 0) return;
    const processed = pairs.map((p) => p.processed);
    const metas = processed.map((p) => ({
      name: p.name,
      kind: p.kind,
      pageCount: p.pageCount,
    }));
    let serverIds: (number | null)[] = processed.map(() => null);
    try {
      if (sessionIdRef.current != null) {
        const r = await api.addDocuments({
          session_id: sessionIdRef.current,
          documents: metas,
        });
        serverIds = processed.map((_, i) => r.document_ids[i] ?? null);
      } else {
        const { docIds } = await ensureSession(metas);
        serverIds = processed.map((_, i) => docIds[i] ?? null);
      }
    } catch {
      setFileError(
        "Os desenhos foram convertidos, mas não foi possível registrar a sessão. Tente anexar novamente.",
      );
    }
    // Re-attaching the SAME file (same name + page count) that a resumed
    // session already holds with an INCOMPLETE reading: transfer the
    // server-saved stages to the new document so its reading resumes at
    // the first unread stage, and mark the resumed entry superseded so
    // the analysis does not also list it as an uncovered drawing.
    processed.forEach((p, i) => {
      const newServerId = serverIds[i] ?? null;
      if (newServerId == null) return;
      const match = resumedDocs.find(
        (d) =>
          d.readingBlocks == null &&
          d.name === p.name &&
          d.pageCount === p.pageCount &&
          !supersededDocIdsRef.current.has(d.serverId) &&
          (serverStagesRef.current.get(d.serverId)?.size ?? 0) > 0,
      );
      if (!match) return;
      supersededDocIdsRef.current.add(match.serverId);
      const byChunk = serverStagesRef.current.get(match.serverId);
      if (!byChunk) return;
      const cache = new Map<number, string>();
      for (const [chunkIndex, findings] of byChunk) {
        const from = chunkIndex * PAGES_PER_CALL + 1;
        const to = Math.min(from + PAGES_PER_CALL - 1, p.pageCount);
        cache.set(chunkIndex, `--- Páginas ${from} a ${to} ---\n${findings}`);
      }
      readCacheRef.current.chunks.set(`doc-${newServerId}`, cache);
    });
    const added: { file: File; doc: SessionFile }[] = pairs.map((pair, i) => ({
      file: pair.file,
      doc: {
        ...pair.processed,
        uid: nextUid(),
        serverId: serverIds[i] ?? null,
        readingBlocks: null,
        serverFile: false,
      },
    }));
    setDocs((prev) => [...prev, ...added.map((a) => a.doc)]);
    if (fileInputRef.current) fileInputRef.current.value = "";
    // Background pipeline: upload each file's bytes and start its
    // server-side job. Sequential and best-effort per file (see header).
    const sidNow = sessionIdRef.current;
    if (sidNow != null) {
      for (const { file, doc } of added) {
        if (doc.serverId == null) continue;
        const serverId = doc.serverId;
        try {
          const reusedFrom = await uploadFileToServer(
            sidNow,
            serverId,
            file,
            (done, total) =>
              setProcessingFile(
                total > 1
                  ? `Enviando “${doc.name}” ao servidor — parte ${done} de ${total}…`
                  : `Enviando “${doc.name}” ao servidor…`,
              ),
          );
          setDocs((prev) =>
            prev.map((d) =>
              d.uid === doc.uid ? { ...d, serverFile: true } : d,
            ),
          );
          if (reusedFrom != null) {
            // Identical content to a complete caderno: reading and
            // images were reused on the server — pull the blocks into
            // the panel and do NOT start a reading.
            const saved = await api
              .getDocumentReadings({ session_id: sidNow })
              .catch(() => null);
            const blocks = saved?.readings.find(
              (r) => r.document_id === serverId,
            )?.blocks;
            if (blocks) {
              setDocs((prev) =>
                prev.map((d) =>
                  d.uid === doc.uid ? { ...d, readingBlocks: blocks } : d,
                ),
              );
            }
          } else {
            await api
              .startDocumentReading({
                session_id: sidNow,
                document_id: serverId,
              })
              .catch(() => {
                // The job could not be spawned now; the first question that
                // needs this drawing starts it again.
              });
          }
        } catch {
          setFileError(
            `“${doc.name}” foi convertido nesta página, mas o envio ao servidor falhou — a leitura dele será feita aqui mesmo, na primeira consulta, como antes.`,
          );
        }
      }
      setProcessingFile(null);
      queryClient.invalidateQueries({
        queryKey: ["getReadingJobs", sidNow],
      });
    }
  }

  function removeDoc(index: number) {
    setDocs((prev) => prev.filter((_, i) => i !== index));
  }

  async function submitAnalysis(focusOverride?: FocusKey) {
    const q = question.trim();
    if (q.length < 3) {
      setQuestionError(
        "Descreva o alarme do supervisório ou o sintoma observado em campo para iniciar o diagnóstico.",
      );
      return;
    }
    setQuestionError(null);
    setQuickHint(null);
    setAnalyzeError(null);
    const activeFocus = focusOverride ?? focus;
    try {
      const { sid } = await ensureSession([]);
      await runAnalysis(sid, q, activeFocus);
    } catch {
      setAnalyzing(false);
      setProgress(null);
      setAnalyzeError(
        "Não foi possível iniciar a sessão de diagnóstico. Tente novamente.",
      );
    }
  }

  function handleQuickAction(key: FocusKey) {
    const selecting = focus !== key;
    setFocus((prev) => (prev === key ? null : key));
    if (question.trim().length >= 3) {
      setQuickHint(null);
      void submitAnalysis(key);
      return;
    }
    // Sem alarme descrito, a consulta rápida não tem base para
    // diagnosticar: em vez de só marcar o botão (parecia quebrado),
    // explica isso JUNTO aos botões e leva o operador ao campo.
    if (selecting) {
      setQuickHint(
        "Descreva o alarme primeiro: escreva o sintoma no campo acima — esta consulta usa o seu texto como base. Depois toque de novo aqui, ou em “Diagnosticar falha”.",
      );
      window.setTimeout(() => {
        const field = document.getElementById("fault-query");
        field?.scrollIntoView({ behavior: "smooth", block: "center" });
        (field as HTMLTextAreaElement | null)?.focus({ preventScroll: true });
      }, 60);
    } else {
      setQuickHint(null);
    }
  }

  // Resuming a session loads its documents AND their saved readings: a
  // drawing that was already read can answer new questions immediately,
  // with no re-attachment and no re-reading.
  async function continueSession(s: SessionSummary) {
    resetSession();
    sessionIdRef.current = s.id;
    setSessionId(s.id);
    setContinuedNote(true);
    setViewingId(s.id);
    try {
      const [sess, readings, jobsInfo] = await Promise.all([
        api.getSession({ session_id: s.id }),
        api.getDocumentReadings({ session_id: s.id }),
        api.getReadingJobs({ session_id: s.id }).catch(() => null),
      ]);
      const byDoc = new Map(
        readings.readings.map((r) => [r.document_id, r.blocks]),
      );
      const jobByDocId = new Map(
        (jobsInfo?.documents ?? []).map((d) => [d.document_id, d]),
      );
      // Stages of readings still in progress: kept in serverStagesRef so
      // re-attaching the same file resumes the reading where it stopped,
      // and counted per document for the panel's partial-progress note.
      const stagesByDoc = new Map<number, Map<number, string>>();
      for (const st of readings.stages) {
        let byChunk = stagesByDoc.get(st.document_id);
        if (!byChunk) {
          byChunk = new Map();
          stagesByDoc.set(st.document_id, byChunk);
        }
        byChunk.set(st.chunk_index, st.findings);
      }
      serverStagesRef.current = stagesByDoc;
      setResumedDocs(
        sess.documents.map((d) => {
          const stageMap = stagesByDoc.get(d.id);
          const stagesRead = stageMap
            ? [...stageMap.keys()].reduce(
                (acc, ci) =>
                  acc +
                  Math.max(
                    0,
                    Math.min(
                      PAGES_PER_CALL,
                      d.page_count - ci * PAGES_PER_CALL,
                    ),
                  ),
                0,
              )
            : 0;
          return {
            uid: nextUid(),
            serverId: d.id,
            name: d.name,
            kind: d.kind === "pdf" ? ("pdf" as const) : ("image" as const),
            pageCount: d.page_count,
            readingBlocks: byDoc.get(d.id) ?? null,
            serverFile: jobByDocId.get(d.id)?.has_file ?? false,
            stagesRead,
          };
        }),
      );
      // Drawings whose bytes are on the server but whose reading is not
      // finished: (re)start their background job — startDocumentReading
      // leaves a live job alone and revives a stalled or failed one only
      // when needed, so reopening the session is enough to resume a
      // reading that was interrupted by closing the app.
      for (const d of sess.documents) {
        const info = jobByDocId.get(d.id);
        if (
          info?.has_file &&
          !byDoc.has(d.id) &&
          info.job_status !== "failed" &&
          !info.non_blocking
        ) {
          void api
            .startDocumentReading({ session_id: s.id, document_id: d.id })
            .catch(() => {});
        }
      }
      // Drawings already read whose pages still have no stored image
      // (read before the durable page-image store existed): start the
      // page-image backfill — it only renders and stores the pages in
      // the background, never re-reads anything — so the diagnosis
      // folha links of this session open from the stored images.
      for (const d of sess.documents) {
        const info = jobByDocId.get(d.id);
        if (
          info?.has_file &&
          byDoc.has(d.id) &&
          info.images_saved < d.page_count &&
          !info.non_blocking
        ) {
          void api
            .startPageImageBackfill({
              session_id: s.id,
              document_id: d.id,
            })
            .catch(() => {});
        }
      }
    } catch {
      // Without the saved readings the session still opens; the panel
      // simply shows no resumed drawings and the history stays readable.
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const totalPages =
    docs.reduce((acc, d) => acc + d.pages.length, 0) +
    resumedDocs.reduce((acc, d) => acc + d.pageCount, 0);

  // Aggregate reading status of every drawing in the session (melhoria
  // 8 da auditoria): shown in the query panel BEFORE the first diagnosis,
  // so the operator sees the one-time reading advancing — or already
  // saved — before tapping "Diagnosticar falha", not only inside the
  // per-drawing notes of the upload panel. "reading" wins while any
  // background job is queued/running; "done" when every drawing has its
  // saved reading; "partial" when saved stages cover some pages but no
  // reading is complete for all; "pending" when nothing was read yet.
  const readingSummary = (() => {
    const entries = [
      ...docs
        .filter(
          (d) =>
            !(
              d.serverId != null &&
              (jobByDoc.get(d.serverId)?.non_blocking ?? false)
            ),
        )
        .map((d) => ({
        pageCount: d.pageCount,
        hasReading: d.readingBlocks != null,
        jobStatus:
          d.serverId != null
            ? (jobByDoc.get(d.serverId)?.job_status ?? null)
            : null,
        pagesRead:
          d.serverId != null
            ? (jobByDoc.get(d.serverId)?.pages_read ?? 0)
            : 0,
      })),
      ...resumedDocs
        .filter((d) => !(jobByDoc.get(d.serverId)?.non_blocking ?? false))
        .map((d) => ({
          pageCount: d.pageCount,
          hasReading: d.readingBlocks != null,
          jobStatus: jobByDoc.get(d.serverId)?.job_status ?? null,
        pagesRead: jobByDoc.get(d.serverId)?.pages_read ?? d.stagesRead,
      })),
    ];
    if (entries.length === 0) return null;
    const total = entries.reduce((a, e) => a + e.pageCount, 0);
    const reading = entries.filter(
      (e) => e.jobStatus === "queued" || e.jobStatus === "running",
    );
    if (reading.length > 0) {
      return {
        kind: "reading" as const,
        read: reading.reduce((a, e) => a + e.pagesRead, 0),
        of: reading.reduce((a, e) => a + e.pageCount, 0),
        total,
      };
    }
    if (entries.every((e) => e.hasReading)) {
      return { kind: "done" as const, read: total, of: total, total };
    }
    const covered = entries.reduce(
      (a, e) => a + (e.hasReading ? e.pageCount : Math.min(e.pagesRead, e.pageCount)),
      0,
    );
    if (covered > 0) {
      return { kind: "partial" as const, read: covered, of: total, total };
    }
    return { kind: "pending" as const, read: 0, of: total, total };
  })();
  const viewing = viewingQuery.data;
  const viewingIsLive = viewingId != null && viewingId === sessionId;
  // Melhoria 14: o cabeçalho da sessão aberta carrega o mesmo sufixo
  // de desambiguação da linha dela no Histórico.
  const viewingTitleSuffix = viewing
    ? titleSuffixFor(viewing.session, historySessions)
    : "";

  // Click on a page/folha link inside a diagnosis: before the browser
  // opens the viewer tab, stash the page images this browser already
  // holds for the live session (the clicked page and its neighbours)
  // into localStorage, where the viewer tab reads them from. When the
  // drawing is not live in this browser there is nothing to stash and
  // the viewer falls back to the server (and says so honestly when the
  // server no longer holds the file either).
  function handleOpenFolha(docId: number, page: number) {
    if (sessionId == null) return;
    const live = docs.find((d) => d.serverId === docId);
    if (!live) return;
    stashFolha(sessionId, docId, live.name, live.pageCount, page, (p) => {
      const img = live.pages[p - 1];
      return img ? img.dataBase64 : null;
    });
  }

  // In-tab open of a folha link (see TurnView): the viewer opens in
  // THIS tab instead of a new one — for EVERY activation, on every
  // device and in every document mode (2026-12-09, the mobile fix):
  // in the Muse app shell a new tab is delivered as a downloadable
  // blob: file ("Não é possível visualizar este tipo de arquivo"),
  // and the earlier blob:-detection gate did not fire on the
  // operator's phone, so no detection is consulted here anymore.
  //
  // The open is done with React state ONLY — no
  // window.location.hash assignment, no history call, no URL change
  // of any kind, in blob: and http(s) documents alike. Setting
  // folhaRoute directly renders the same viewer; "Voltar ao
  // diagnóstico" clears the state (see the onClose below). The hash
  // route survives only for a tab opened directly at #/folha?… by
  // the browser itself (initial-load parse in the folhaRoute state
  // initializer), never as a result of tapping a diagnosis link.
  // Also the fallback when the standalone tab cannot be opened
  // (popups blocked) or its open throws.
  function handleOpenFolhaInTab(
    targetSessionId: number,
    docId: number,
    page: number,
  ) {
    setFolhaInTab(true);
    setFolhaRoute({ sessionId: targetSessionId, documentId: docId, page });
  }

  // Standalone folha tab (http(s) documents only): the new tab is
  // opened empty and THIS tab writes the folha page into it: the page
  // image is fetched from the server (getDocumentPageImage, the
  // durable stored image) here, where the action channel works. The
  // written page has no script of its own (inline script does not run
  // in it in the operator's browser), so once the ready page is
  // written this tab wires its Anterior/Fechar/Próxima buttons
  // directly (wireStandaloneFolhaTab). If popups are blocked, the
  // viewer opens in this tab instead (hash route).
  //
  // 2026-12-09 (v34): in blob: mode this function NEVER calls
  // window.open — for ANY gesture. The operator's phone, confirmed
  // running v33 in the header, still produced a fresh blob: black
  // screen ("Não é possível visualizar este tipo de arquivo") on
  // every tap, and this window.open was the only one left in the
  // client. So in blob: mode the new-tab gesture falls back to the
  // in-tab viewer, exactly like a plain tap: no code path in blob:
  // mode can open a new tab anymore. The http(s) desktop behaviour
  // below is unchanged.
  function handleOpenFolhaStandalone(
    targetSessionId: number,
    docId: number,
    page: number,
  ) {
    if (isBlobDocument()) {
      handleOpenFolhaInTab(targetSessionId, docId, page);
      return;
    }
    const win = window.open("", "_blank");
    if (!win) {
      handleOpenFolhaInTab(targetSessionId, docId, page);
      return;
    }
    const writePage = (html: string) => {
      try {
        win.document.open();
        win.document.write(html);
        win.document.close();
      } catch {
        // The tab is gone or not writable — nothing more can be done
        // from here; the operator still has the diagnosis tab open.
      }
    };
    writePage(
      buildStandaloneFolhaHtml({
        status: "loading",
        sessionId: targetSessionId,
        documentId: docId,
        page,
        docName: null,
        totalPages: null,
        image: null,
      }),
    );
    void (async () => {
      try {
        let res = await api.getDocumentPageImage({
          session_id: targetSessionId,
          document_id: docId,
          page,
        });
        for (let i = 0; i < 60 && res.preparing && !win.closed; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          res = await api.getDocumentPageImage({
            session_id: targetSessionId,
            document_id: docId,
            page,
          });
        }
        if (win.closed) return;
        const ready = Boolean(res.available && res.data_base64);
        writePage(
          buildStandaloneFolhaHtml({
            status: ready ? "ready" : "unavailable",
            sessionId: targetSessionId,
            documentId: docId,
            page,
            docName: res.document_name,
            totalPages: res.page_count,
            image: res.data_base64,
          }),
        );
        if (ready && !win.closed) {
          wireStandaloneFolhaTab(
            win,
            targetSessionId,
            docId,
            page,
            res.page_count,
            res.document_name,
            res.data_base64,
          );
        }
      } catch {
        if (win.closed) return;
        writePage(
          buildStandaloneFolhaHtml({
            status: "error",
            sessionId: targetSessionId,
            documentId: docId,
            page,
            docName: null,
            totalPages: null,
            image: null,
          }),
        );
      }
    })();
  }

  const liveLinkCtx =
    sessionId == null
      ? null
      : makeLinkCtx(
          sessionId,
          [
            ...docs
              .filter(
                (d) =>
                  d.serverId != null &&
                  !isNonBlockingDuplicate(jobByDoc.get(d.serverId)),
              )
              .map((d) => ({
                id: d.serverId as number,
                name: d.name,
                pageCount: d.pageCount,
              })),
            ...resumedDocs
              .filter(
                (d) => !isNonBlockingDuplicate(jobByDoc.get(d.serverId)),
              )
              .map((d) => ({
                id: d.serverId,
                name: d.name,
                pageCount: d.pageCount,
              })),
          ],
          [
            ...docs
              .filter((d) => d.serverId != null && d.readingBlocks != null)
              .map((d) => ({
                document_id: d.serverId as number,
                blocks: d.readingBlocks as string[],
              })),
            ...resumedDocs
              .filter((d) => d.readingBlocks != null)
              .map((d) => ({
                document_id: d.serverId,
                blocks: d.readingBlocks as string[],
              })),
          ],
          liveTurns.map((t) => t.markdown),
        );

  const viewingLinkCtx =
    viewing && viewingId != null
      ? makeLinkCtx(
          viewingId,
          viewing.documents
            .filter((d) => !isNonBlockingDuplicate(d))
            .map((d) => ({
              id: d.id,
              name: d.name,
              pageCount: d.page_count,
            })),
          (viewingReadingsQuery.data?.readings ?? []).map((r) => ({
            document_id: r.document_id,
            blocks: r.blocks,
          })),
          viewing.turns.map((t) => t.markdown),
        )
      : null;

  // --- Exportação do diagnóstico (rodada 3, item 7) -------------------------
  // Read-only download: gathers citations (resolved exactly as the
  // tela resolves them), the operator's marked folhas and — for the
  // PDF — the cited/marked folha images with markings drawn on.
  // Nothing saved is altered; an unavailable image is named in the
  // file instead of failing the whole export, and a failure to even
  // CHECK the markings aborts with a clear message rather than
  // exporting a file that wrongly claims "nenhuma folha marcada".
  function downloadExportFile(
    content: BlobPart,
    filename: string,
    mime: string,
  ): void {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportDiagnosis(
    targetSessionId: number,
    sessionTitle: string,
    documents: { id: number; name: string; pageCount: number }[],
    linkCtx: FolhaLinkContext | null,
    turn: LiveTurn,
    format: "txt" | "pdf",
  ): Promise<string> {
    const exportedAt = new Date().toISOString();
    const citations = linkCtx
      ? extractFolhaCitations(
          normalizeDiagnosisMarkdown(turn.markdown),
          linkCtx,
        )
      : { resolved: [], ambiguous: [] };
    const markedPages: ExportMarkedPage[] = [];
    const shapesByTarget = new Map<string, AnnotShape[]>();
    for (const doc of documents) {
      let pages: { page: number; shapes: AnnotShape[] }[];
      try {
        const res = await api.getPageAnnotations({
          session_id: targetSessionId,
          document_id: doc.id,
        });
        pages = res.pages;
      } catch {
        throw new Error(
          "Não foi possível conferir as marcações das folhas agora, então a exportação foi interrompida para não gerar um arquivo incompleto. Verifique a conexão e tente de novo — nada do que está salvo foi alterado.",
        );
      }
      for (const entry of pages) {
        if (entry.shapes.length === 0) continue;
        markedPages.push({
          docId: doc.id,
          docName: doc.name,
          page: entry.page,
          shapeCount: entry.shapes.length,
        });
        shapesByTarget.set(`${doc.id}:${entry.page}`, entry.shapes);
      }
    }
    const input: DiagnosisExportInput = {
      sessionId: targetSessionId,
      sessionTitle,
      exportedAt,
      question: turn.question,
      focusLabel:
        turn.focus && FOCUS_LABELS[turn.focus]
          ? (FOCUS_LABELS[turn.focus] ?? null)
          : null,
      diagnosisCreatedAt: turn.created_at,
      markdown: turn.markdown,
      documents,
      citations: citations.resolved,
      ambiguousCitations: citations.ambiguous,
      markedPages,
    };
    const filename = diagnosisExportFilename(input, format);
    if (format === "txt") {
      downloadExportFile(
        buildDiagnosisExportText(input),
        filename,
        "text/plain;charset=utf-8",
      );
      return filename;
    }
    // PDF: union of cited + marked folhas, one image page each.
    const targets = new Map<
      string,
      { docId: number; docName: string; page: number; fl: number | null }
    >();
    for (const c of citations.resolved) {
      targets.set(`${c.docId}:${c.page}`, {
        docId: c.docId,
        docName: c.docName,
        page: c.page,
        fl: c.fl,
      });
    }
    for (const m of markedPages) {
      const key = `${m.docId}:${m.page}`;
      if (!targets.has(key)) {
        targets.set(key, {
          docId: m.docId,
          docName: m.docName,
          page: m.page,
          fl: null,
        });
      }
    }
    const images: ExportFolhaImage[] = [];
    for (const target of targets.values()) {
      const shapes =
        shapesByTarget.get(`${target.docId}:${target.page}`) ?? [];
      let dataBase64: string | null = null;
      try {
        const res = await api.getDocumentPageImage({
          session_id: targetSessionId,
          document_id: target.docId,
          page: target.page,
        });
        if (res.available && res.data_base64) dataBase64 = res.data_base64;
      } catch {
        dataBase64 = null;
      }
      if (!dataBase64) {
        // Live drawing in this browser: its converted pages are the
        // same 1350px renders the server stores.
        const live = docs.find((d) => d.serverId === target.docId);
        dataBase64 = live?.pages[target.page - 1]?.dataBase64 ?? null;
      }
      if (dataBase64 && shapes.length > 0) {
        try {
          dataBase64 = await renderAnnotatedJpegBase64(dataBase64, shapes);
        } catch {
          // Keep the plain folha; the caption still names the markings.
        }
      }
      images.push({
        docId: target.docId,
        docName: target.docName,
        page: target.page,
        fl: target.fl,
        marked: shapes.length > 0,
        shapeCount: shapes.length,
        dataBase64,
      });
    }
    const pdf = buildDiagnosisPdf(input, images);
    downloadExportFile(
      pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer,
      filename,
      "application/pdf",
    );
    return filename;
  }

  const liveExportDocuments = [
    ...docs
      .filter((d) => d.serverId != null)
      .map((d) => ({
        id: d.serverId as number,
        name: d.name,
        pageCount: d.pageCount,
      })),
    ...resumedDocs.map((d) => ({
      id: d.serverId,
      name: d.name,
      pageCount: d.pageCount,
    })),
  ].filter(
    (d, i, all) => all.findIndex((o) => o.id === d.id) === i,
  );
  const liveSessionTitle =
    historySessions.find((s) => s.id === sessionId)?.title ??
    liveTurns[liveTurns.length - 1]?.question ??
    "Sessão atual";

  // --- Cópia offline de leitura (rodada 3, item 9) --------------------------
  // The last opened diagnosis + consulted folhas, kept ON THE DEVICE
  // (IndexedDB, localStorage fallback) and sealed with the save
  // date/time. Shown when the app is open but the server does not
  // answer; never presented as current data, and new diagnoses /
  // reading / chat still require connection. The artifact cannot
  // register a service worker inside the shell's sandboxed document,
  // so loading the app itself with zero connection is NOT promised —
  // the panel says exactly that.
  const [offlineCopy, setOfflineCopy] = useState<OfflineCopy | null>(null);
  const [offlineOpen, setOfflineOpen] = useState(false);
  const [offlineNote, setOfflineNote] = useState<string | null>(null);
  // Starts optimistic: navigator.onLine can report false in
  // sandboxed/webview contexts even while the server answers fine
  // (the audit capture showed the false "sem resposta do servidor"
  // banner over a fully loaded history). Only a real offline EVENT
  // after load, or a failed history query, marks the server as
  // unreachable below.
  const [browserOnline, setBrowserOnline] = useState(true);
  useEffect(() => {
    let alive = true;
    void loadOfflineCopy().then((copy) => {
      if (alive) setOfflineCopy(copy);
    });
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    // Folha consultada (visualizador interno ou aba avulsa) grava na
    // cópia fora deste estado: ao voltar o foco para esta aba, o
    // painel relê a cópia em vez de mostrar a contagem velha.
    const onFocus = () => {
      void loadOfflineCopy().then((copy) => {
        if (alive) setOfflineCopy(copy);
      });
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  // Voltar da folha para o diagnóstico também relê a cópia: a folha
  // que acabou de ser consultada já entra na contagem do painel.
  useEffect(() => {
    if (folhaRoute) return;
    let alive = true;
    const reload = () => {
      void loadOfflineCopy().then((copy) => {
        if (alive && copy) setOfflineCopy(copy);
      });
    };
    reload();
    // A descarga da fila offline ao sair da folha é assíncrona
    // (renderizar + IndexedDB): a primeira releitura pode chegar
    // antes de ela pousar. Repetir em intervalos curtos garante
    // que o painel reflita a folha recém-consultada sem o operador
    // precisar recarregar o app.
    const t1 = window.setTimeout(reload, 700);
    const t2 = window.setTimeout(reload, 1800);
    return () => {
      alive = false;
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [folhaRoute]);
  // Server unreachable (or browser offline) with a copy on the
  // device: open it automatically, sealed as offline.
  const serverUnreachable =
    sessionsQuery.isError || (!browserOnline && !sessionsQuery.isSuccess);
  useEffect(() => {
    if (serverUnreachable && offlineCopy) setOfflineOpen(true);
  }, [serverUnreachable, offlineCopy]);

  const offlineSavedKeyRef = useRef<string>("");
  useEffect(() => {
    // Save the diagnosis the operator is looking at: the open
    // history session's latest turn, or the live session's latest.
    const fromViewing =
      viewing && viewing.turns.length > 0
        ? {
            sessionId: viewing.session.id,
            sessionTitle: viewing.session.title,
            turn: viewing.turns[viewing.turns.length - 1] as LiveTurn,
            documents: viewing.documents.map((d) => ({
              id: d.id,
              name: d.name,
              pageCount: d.page_count,
            })),
          }
        : null;
    const fromLive =
      !fromViewing && sessionId != null && liveTurns.length > 0
        ? {
            sessionId,
            sessionTitle: liveSessionTitle,
            turn: liveTurns[liveTurns.length - 1] as LiveTurn,
            documents: liveExportDocuments,
          }
        : null;
    const source = fromViewing ?? fromLive;
    if (!source) return;
    const key = `${source.sessionId}:${source.turn.id}:${source.turn.markdown.length}`;
    if (offlineSavedKeyRef.current === key) return;
    offlineSavedKeyRef.current = key;
    void saveOfflineDiagnosis({
      sessionId: source.sessionId,
      sessionTitle: source.sessionTitle,
      question: source.turn.question,
      focusLabel:
        source.turn.focus && FOCUS_LABELS[source.turn.focus]
          ? (FOCUS_LABELS[source.turn.focus] ?? null)
          : null,
      markdown: source.turn.markdown,
      diagnosisCreatedAt: source.turn.created_at,
      documents: source.documents,
      savedAt: new Date().toISOString(),
    }).then(async (kind) => {
      if (kind === "none") {
        setOfflineNote(
          "Não foi possível guardar a cópia offline neste aparelho (armazenamento local indisponível ou cheio). Sem conexão, o diagnóstico não abrirá aqui.",
        );
        return;
      }
      setOfflineNote(null);
      setOfflineCopy(await loadOfflineCopy());
    });
    // liveExportDocuments/liveSessionTitle are derived each render;
    // the key guard above is what prevents repeat saves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewing, sessionId, liveTurns]);

  // A tab opened from a diagnosis page/folha link renders ONLY the
  // folha viewer (all hooks above have already run for this render).
  if (folhaRoute) {
    return (
      <FolhaViewer
        key={`${folhaRoute.sessionId}-${folhaRoute.documentId}`}
        sessionId={folhaRoute.sessionId}
        documentId={folhaRoute.documentId}
        initialPage={folhaRoute.page}
        onClose={
          folhaInTab
            ? () => {
                // The in-tab viewer was opened by React state alone
                // (see handleOpenFolhaInTab), in every document
                // mode, so going back is just clearing the state —
                // no history.back(), no hash assignment, no URL
                // change of any kind for the shell to intercept.
                setFolhaRoute(null);
                setFolhaInTab(false);
              }
            : undefined
        }
      />
    );
  }

  return (
    <div
      ref={rootRef}
      className="min-h-screen bg-[var(--bg)] text-[var(--text)]"
    >
      {/* Console header */}
      <header className="sticky top-0 z-20 bg-[var(--surface)]/90 pt-safe backdrop-blur">
        {/* Direção A (2026-12-11, auditoria Hallmark + Unslop — painel
            refinado, só subtrair): saíram o raio em quadrado como logo,
            o selo "IA especialista ativa" com ponto pulsante e o chip
            de versão. O cabeçalho vira uma linha só em qualquer largura
            (título + subtítulo em caixa normal à esquerda, Recarregar e
            Nova sessão à direita), para a ação de anexar desenho caber
            na primeira tela do celular em campo. */}
        <div className="mx-auto flex max-w-[920px] flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-extrabold tracking-tight text-white">
              HydroDiag AI
            </h1>
            <p className="text-xs leading-snug text-[var(--dim)]">
              Diagnóstico eletromecânico · PCH/UHE · v64
            </p>
          </div>
          {/* Operator request (2026-12-09): a reload button in the
              header, so he can force a fresh load of the live build
              and settle whether the panel really closed/reloaded —
              a plain location.reload(), nothing else. Melhoria 13
              da auditoria: o title explica o que o botão faz (e o
              que ele NÃO apaga) — antes nada dizia para que servia. */}
          <button
            type="button"
            onClick={() => window.location.reload()}
            aria-label="Recarregar o aplicativo"
            title="Recarrega o aplicativo e busca a versão mais recente. Suas sessões, diagnósticos e leituras salvas não são apagados."
            className="flex shrink-0 items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-xs font-semibold text-[var(--dim)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            Recarregar
          </button>
          {/* Melhoria 13 da auditoria: "Nova sessão" só é oferecido
              quando há algo para reiniciar — numa tela já vazia (sem
              sessão, sem desenhos, sem diagnósticos) o botão não tinha
              efeito nenhum e parecia quebrado. */}
          {(sessionId != null ||
            docs.length > 0 ||
            resumedDocs.length > 0 ||
            liveTurns.length > 0) && (
            <button
              type="button"
              onClick={resetSession}
              aria-label="Nova sessão"
              title="Fecha a sessão atual e começa uma nova, em branco. As sessões salvas continuam no Histórico."
              className="flex shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <Plus className="h-4 w-4" aria-hidden />
              <span className="hidden min-[480px]:inline">Nova sessão</span>
            </button>
          )}
        </div>
        <div
          className="gsap-rule h-[2px] bg-[var(--accent)]"
          aria-hidden
        />
      </header>

      <main className="mx-auto max-w-[920px] px-3 pb-12 sm:px-4">
        <div className="mt-5 space-y-5">
          {/* Console column: drawings + query */}
          <div className="space-y-5">
            {/* Upload box */}
            <section
              aria-label="Desenhos da sessão"
              className="gsap-in rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
            >
              <div className="section-tick flex items-center justify-between rounded-t-[var(--radius)] border-b border-[var(--border)] px-4 py-2.5">
                <h2 className="flex items-center gap-2 font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
                  <span
                    aria-hidden="true"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--accent)] text-xs font-bold tracking-normal text-[var(--accent)]"
                  >
                    1
                  </span>
                  Passo 1 · Desenhos da sessão
                </h2>
                {docs.length + resumedDocs.length > 0 ? (
                  <span className="whitespace-nowrap font-mono text-xs text-[var(--accent)]">
                    {docs.length + resumedDocs.length === 1
                      ? "1 desenho"
                      : `${docs.length + resumedDocs.length} desenhos`}{" "}
                    ·{" "}
                    {totalPages === 1
                      ? "1 página"
                      : `${totalPages} páginas`}
                  </span>
                ) : null}
              </div>
              <div className="px-4 py-4">
                {docs.length === 0 &&
                resumedDocs.length === 0 &&
                !continuedNote ? (
                  <figure className="mb-4 overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border)]">
                    {/* Ilustração de boas-vindas (Design 7 da
                        auditoria): um unifilar de usina em estilo
                        blueprint — traço ciano sobre o aço do console,
                        papel milimétrico ao fundo — gerada para esta
                        tela e servida como asset próprio do app. Só
                        aparece na tela vazia: anexado o primeiro
                        desenho, ela sai e o painel vira só trabalho. */}
                    <img
                      src={onboardingBlueprint}
                      alt="Ilustração em estilo blueprint de um diagrama unifilar de usina hidrelétrica: gerador, transformador, disjuntores, barramento e motor de bomba de drenagem, em traços ciano sobre fundo azul-escuro quadriculado"
                      className="block h-24 w-full object-cover sm:h-44"
                      loading="lazy"
                    />
                    <figcaption className="bg-[var(--well)] px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
                      Do alarme no supervisório à folha exata do caderno —
                      a leitura completa roda em segundo plano, mesmo com
                      a página fechada.
                    </figcaption>
                  </figure>
                ) : null}
                <input
                  ref={fileInputRef}
                  id="drawing-upload"
                  type="file"
                  accept="application/pdf,image/jpeg,image/png"
                  multiple
                  className="sr-only"
                  onChange={(e) => void handleFiles(e.target.files)}
                />
                <label
                  htmlFor="drawing-upload"
                  className="flex cursor-pointer flex-col items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-4 py-5 text-center hover:border-[var(--accent)]"
                >
                  {docs.length === 0 ? (
                    <UploadCloud
                      className="h-8 w-8 text-[var(--accent)]"
                      aria-hidden
                    />
                  ) : (
                    <FilePlus2
                      className="h-8 w-8 text-[var(--accent)]"
                      aria-hidden
                    />
                  )}
                  <span className="text-sm font-bold text-white">
                    {docs.length === 0
                      ? "Anexar desenho (PDF ou foto)"
                      : "Adicionar próximo desenho na sequência"}
                  </span>
                  <span className="text-xs leading-relaxed text-[var(--dim)]">
                    Cadernos unifilares e funcionais /EL, mecânicos /ME,
                    relação de materiais /RM e régua de bornes /RB — ou foto
                    JPG/PNG tirada em campo
                  </span>
                </label>

                {processingFile ? (
                  <p className="mt-3 flex items-center gap-2 font-mono text-xs text-[var(--accent)]">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                    {processingFile}
                  </p>
                ) : null}
                {fileError ? (
                  <p className="mt-3 flex items-start gap-2 text-sm text-[var(--fault)]">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden
                    />
                    {fileError}
                  </p>
                ) : null}
                {continuedNote && docs.length === 0 && resumedDocs.length === 0 ? (
                  <p className="mt-3 rounded-[var(--radius-sm)] border border-[var(--warn)] bg-[var(--warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
                    Sessão retomada do histórico: o contexto das análises
                    anteriores será mantido. Anexe novamente os desenhos para
                    que a IA leia as páginas nesta nova consulta.
                  </p>
                ) : null}

                {resumedDocs.length > 0 ? (
                  <ul className="mt-4 space-y-3">
                    {resumedDocs.map((doc) => (
                      <li
                        key={doc.uid}
                        className="rounded-[var(--radius-sm)] bg-[var(--well)] px-3 py-2.5"
                      >
                        <div className="flex items-start gap-2">
                          {doc.kind === "pdf" ? (
                            <FileText
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                              aria-hidden
                            />
                          ) : (
                            <ImageIcon
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                              aria-hidden
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-white">
                              {doc.name}
                            </p>
                            <p className="font-mono text-xs text-[var(--dim)]">
                              {doc.kind === "pdf"
                                ? doc.pageCount === 1
                                  ? "PDF · 1 página"
                                  : `PDF · ${doc.pageCount} páginas`
                                : "Foto de campo"}
                            </p>
                            {jobByDoc.get(doc.serverId) ? (
                              <p className="mt-1.5">
                                <HealthBadge
                                  kind={
                                    jobByDoc.get(doc.serverId)
                                      ?.health_kind ?? "pending"
                                  }
                                  badge={
                                    jobByDoc.get(doc.serverId)
                                      ?.health_badge ?? ""
                                  }
                                />
                              </p>
                            ) : null}
                            {jobByDoc.get(doc.serverId)?.removable &&
                            sessionId != null ? (
                              <DuplicateDocNote
                                detail={
                                  jobByDoc.get(doc.serverId)
                                    ?.health_detail ?? ""
                                }
                                onRemove={() =>
                                  deleteDuplicateDocMut.mutate({
                                    session_id: sessionId,
                                    document_id: doc.serverId,
                                  })
                                }
                                removing={
                                  deleteDuplicateDocMut.isPending &&
                                  deleteDuplicateDocMut.variables
                                    ?.document_id === doc.serverId
                                }
                              />
                            ) : isNonBlockingDuplicate(
                                jobByDoc.get(doc.serverId),
                              ) ? (
                              // Duplicado não-bloqueante (conserto do botão
                              // morto): só a nota do duplicado — nunca a
                              // nota de falha/retry da leitura, que o
                              // servidor sempre recusaria.
                              <p className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-[var(--warn)]">
                                <AlertTriangle
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                <span>
                                  {jobByDoc.get(doc.serverId)
                                    ?.health_detail ??
                                    "Desenho duplicado de um caderno já completo — não bloqueia as consultas."}
                                </span>
                              </p>
                            ) : doc.readingBlocks ? (
                              <p className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-[var(--ok)]">
                                <CheckCircle2
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                Leitura salva — será reutilizada, sem reler o
                                desenho
                              </p>
                            ) : shouldShowReadingBackgroundNote(
                                jobByDoc.get(doc.serverId),
                              ) &&
                              ((jobByDoc.get(doc.serverId)?.job_status ??
                                null) != null ||
                                doc.serverFile) ? (
                              <ReadingBackgroundNote
                                jobStatus={
                                  jobByDoc.get(doc.serverId)?.job_status ??
                                  null
                                }
                                jobError={
                                  jobByDoc.get(doc.serverId)?.job_error ??
                                  null
                                }
                                pagesRead={
                                  jobByDoc.get(doc.serverId)?.pages_read ??
                                  doc.stagesRead
                                }
                                pageCount={doc.pageCount}
                                serverFile={doc.serverFile}
                                onRetry={() =>
                                  retryBackgroundReading(doc.serverId)
                                }
                              />
                            ) : doc.stagesRead > 0 ? (
                              <p className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-[var(--warn)]">
                                <AlertTriangle
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                Leitura parcial salva — {doc.stagesRead} de{" "}
                                {doc.pageCount} páginas já lidas. Anexe o
                                desenho novamente: a leitura continua de onde
                                parou, sem reler essas páginas
                              </p>
                            ) : (
                              <p className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-[var(--warn)]">
                                <AlertTriangle
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                Sem leitura salva — anexe o desenho novamente
                                para incluí-lo nas próximas consultas
                              </p>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {docs.length > 0 ? (
                  <ul className="mt-4 space-y-3">
                    {docs.map((doc, di) => (
                      <li
                        key={`${doc.name}-${di}`}
                        className="rounded-[var(--radius-sm)] bg-[var(--well)] px-3 py-2.5"
                      >
                        <div className="flex items-start gap-2">
                          {doc.kind === "pdf" ? (
                            <FileText
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                              aria-hidden
                            />
                          ) : (
                            <ImageIcon
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                              aria-hidden
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-white">
                              {doc.name}
                            </p>
                            <p className="font-mono text-xs text-[var(--dim)]">
                              {doc.kind === "pdf"
                                ? doc.pageCount === 1
                                  ? "PDF · 1 página"
                                  : `PDF · ${doc.pageCount} páginas`
                                : "Foto de campo"}
                              {doc.truncated
                                ? ` · convertidas só as ${doc.pages.length} primeiras páginas`
                                : ""}
                            </p>
                            {doc.serverId != null &&
                            jobByDoc.get(doc.serverId) ? (
                              <p className="mt-1.5">
                                <HealthBadge
                                  kind={
                                    jobByDoc.get(doc.serverId)
                                      ?.health_kind ?? "pending"
                                  }
                                  badge={
                                    jobByDoc.get(doc.serverId)
                                      ?.health_badge ?? ""
                                  }
                                />
                              </p>
                            ) : null}
                            {doc.serverId != null &&
                            jobByDoc.get(doc.serverId)?.removable &&
                            sessionId != null ? (
                              <DuplicateDocNote
                                detail={
                                  jobByDoc.get(doc.serverId)
                                    ?.health_detail ?? ""
                                }
                                onRemove={() => {
                                  if (doc.serverId != null) {
                                    deleteDuplicateDocMut.mutate({
                                      session_id: sessionId,
                                      document_id: doc.serverId,
                                    });
                                  }
                                }}
                                removing={
                                  deleteDuplicateDocMut.isPending &&
                                  deleteDuplicateDocMut.variables
                                    ?.document_id === doc.serverId
                                }
                              />
                            ) : doc.serverId != null &&
                              isNonBlockingDuplicate(
                                jobByDoc.get(doc.serverId),
                              ) ? (
                              // Duplicado não-bloqueante: sem nota de
                              // falha/retry (botão morto) — só o detalhe.
                              <p className="mt-1 flex items-start gap-1.5 text-xs leading-relaxed text-[var(--warn)]">
                                <AlertTriangle
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                <span>
                                  {jobByDoc.get(doc.serverId)
                                    ?.health_detail ??
                                    "Desenho duplicado de um caderno já completo — não bloqueia as consultas."}
                                </span>
                              </p>
                            ) : doc.readingBlocks ? (
                              <p className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-[var(--ok)]">
                                <CheckCircle2
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden
                                />
                                Leitura salva — as próximas consultas a
                                reutilizam, sem reler o desenho
                              </p>
                            ) : shouldShowReadingBackgroundNote(
                                doc.serverId != null
                                  ? jobByDoc.get(doc.serverId)
                                  : null,
                              ) ? (
                              <ReadingBackgroundNote
                                jobStatus={
                                  doc.serverId != null
                                    ? (jobByDoc.get(doc.serverId)
                                        ?.job_status ?? null)
                                    : null
                                }
                                jobError={
                                  doc.serverId != null
                                    ? (jobByDoc.get(doc.serverId)
                                        ?.job_error ?? null)
                                    : null
                                }
                                pagesRead={
                                  doc.serverId != null
                                    ? (jobByDoc.get(doc.serverId)
                                        ?.pages_read ?? 0)
                                    : 0
                                }
                                pageCount={doc.pageCount}
                                serverFile={doc.serverFile}
                                onRetry={
                                  doc.serverId != null
                                    ? () => {
                                        if (doc.serverId != null) {
                                          retryBackgroundReading(
                                            doc.serverId,
                                          );
                                        }
                                      }
                                    : null
                                }
                              />
                            ) : null}
                          </div>
                          <button
                            type="button"
                            onClick={() => removeDoc(di)}
                            aria-label={`Remover ${doc.name}`}
                            className="flex h-11 w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
                          >
                            <X className="h-4 w-4" aria-hidden />
                          </button>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {doc.pages.map((p, pi) => (
                            <img
                              key={pi}
                              src={`data:image/jpeg;base64,${p.thumb}`}
                              alt={`${doc.name} — miniatura da página ${pi + 1}`}
                              className="h-12 w-10 border border-[var(--border)] object-cover"
                              loading="lazy"
                            />
                          ))}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : null}

              </div>
            </section>

            {/* Fault query box */}
            <section
              aria-label="Consulta de falha ou alarme"
              className="gsap-in rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
            >
              <div className="section-tick rounded-t-[var(--radius)] border-b border-[var(--border)] px-4 py-2.5">
                <h2 className="flex items-center gap-2 font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
                  <span
                    aria-hidden="true"
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--accent)] text-xs font-bold tracking-normal text-[var(--accent)]"
                  >
                    2
                  </span>
                  Passo 2 · Consulta de falha / alarme
                </h2>
              </div>
              <div className="px-4 py-4">
                <label
                  htmlFor="fault-query"
                  className="text-sm font-semibold text-white"
                >
                  Alarme do supervisório ou sintoma em campo
                </label>
                <textarea
                  id="fault-query"
                  value={question}
                  onChange={(e) => {
                    setQuestion(e.target.value);
                    if (questionError) setQuestionError(null);
                    if (e.target.value.trim().length >= 3) {
                      setQuickHint(null);
                    }
                  }}
                  rows={3}
                  {...FIELDS.analyzeFault.question}
                  placeholder="Ex.: Está sinalizando no supervisório baixa pressão de óleo na UHLM"
                  className="mt-2 w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-3 py-2.5 text-sm text-[var(--text)] placeholder:text-[var(--placeholder)] focus:border-[var(--accent)] focus:outline-none"
                />
                {questionError ? (
                  <p className="mt-2 text-sm text-[var(--fault)]">
                    {questionError}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {EXAMPLES.map((ex) => (
                    <button
                      key={ex}
                      type="button"
                      onClick={() => {
                        setQuestion(ex);
                        setQuestionError(null);
                        setQuickHint(null);
                      }}
                      className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-left text-xs text-[var(--dim)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                    >
                      {ex}
                    </button>
                  ))}
                </div>

                <p className="mt-4 text-sm font-semibold text-white">
                  Consultas rápidas
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                  Elas usam o alarme que você descreveu acima como base e já
                  disparam o diagnóstico com esse foco.
                </p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {FOCUS_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const selected = focus === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleQuickAction(opt.key)}
                        className={`flex items-center gap-2 rounded-[var(--radius-sm)] border px-3 py-2.5 text-left text-[13px] font-semibold leading-snug ${
                          selected
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:border-[var(--accent)]"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" aria-hidden />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {quickHint ? (
                  <p
                    role="alert"
                    className="anim-pop mt-3 flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2.5 text-sm leading-relaxed text-[var(--warn)]"
                  >
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden
                    />
                    {quickHint}
                  </p>
                ) : null}

                {readingSummary ? (
                  <div className="mt-4 rounded-[var(--radius-sm)] bg-[var(--well)] px-3 py-2.5">
                    {readingSummary.kind === "reading" ? (
                      <>
                        <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--text)]">
                          <Loader2
                            className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-[var(--accent)]"
                            aria-hidden
                          />
                          Leitura dos desenhos em andamento no servidor:{" "}
                          {readingSummary.read} de {readingSummary.of}{" "}
                          páginas já lidas. Você já pode descrever o alarme e
                          diagnosticar — a consulta aguarda a leitura
                          terminar.
                        </p>
                        <div
                          className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--border)]"
                          role="progressbar"
                          aria-valuenow={
                            readingSummary.of > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (readingSummary.read / readingSummary.of) *
                                      100,
                                  ),
                                )
                              : 0
                          }
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label={`Leitura dos desenhos: ${readingSummary.read} de ${readingSummary.of} páginas`}
                        >
                          <div
                            className="progress-live h-full rounded-full bg-[var(--accent)] transition-[width] duration-500 ease-out"
                            style={{
                              width: `${
                                readingSummary.of > 0
                                  ? Math.min(
                                      100,
                                      Math.round(
                                        (readingSummary.read /
                                          readingSummary.of) *
                                          100,
                                      ),
                                    )
                                  : 0
                              }%`,
                            }}
                          />
                        </div>
                      </>
                    ) : readingSummary.kind === "done" ? (
                      <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--ok)]">
                        <CheckCircle2
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden
                        />
                        Leitura completa e salva:{" "}
                        {readingSummary.total === 1
                          ? "1 página já lida"
                          : `${readingSummary.total} páginas já lidas`}{" "}
                        — o diagnóstico usa a leitura salva, sem reler o
                        caderno.
                      </p>
                    ) : readingSummary.kind === "partial" ? (
                      <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--warn)]">
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden
                        />
                        Leitura parcial salva: {readingSummary.read} de{" "}
                        {readingSummary.total} páginas já lidas — a
                        primeira consulta continua a leitura de onde parou.
                      </p>
                    ) : (
                      <p className="flex items-start gap-2 text-xs leading-relaxed text-[var(--dim)]">
                        <BookOpen
                          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                          aria-hidden
                        />
                        A leitura completa de cada desenho acontece uma
                        única vez — em segundo plano no servidor ou junto da
                        primeira consulta — e fica salva para todas as
                        próximas perguntas.
                      </p>
                    )}
                  </div>
                ) : null}

                {/* Item Design 1 da auditoria, CONFIRMADO por captura
                    (v51/v52): o par deste CTA é texto ESCURO sobre
                    ciano — `text-[var(--on-accent)]` (#062830) sobre
                    `bg-[var(--accent)]` (#22D3EE), contraste ≈8,6:1,
                    acima do AA (4,5:1); no hover o fundo clareia
                    (--accent-bright) e o contraste sobe. Texto claro
                    sobre este ciano reprovaria (≈1,6:1) — não trocar
                    o token do texto. */}
                <button
                  type="button"
                  onClick={() => void submitAnalysis()}
                  disabled={analyzing}
                  className={`mt-4 flex w-full items-center justify-center gap-2 rounded-[var(--radius-sm)] bg-[var(--accent)] px-4 py-3 text-base font-extrabold text-[var(--on-accent)] hover:bg-[var(--accent-bright)] disabled:cursor-wait disabled:opacity-70 ${analyzing ? "progress-live" : ""}`}
                >
                  {analyzing ? (
                    <>
                      <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
                      {progress ?? "Analisando desenhos…"}
                    </>
                  ) : (
                    <>
                      <Activity className="h-5 w-5" aria-hidden />
                      Diagnosticar falha
                    </>
                  )}
                </button>
                {analyzing ? (
                  <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
                    Na primeira consulta de cada desenho, o caderno inteiro é
                    lido em grupos de {PAGES_PER_CALL} páginas e cada etapa
                    concluída fica salva no servidor na hora — nas próximas
                    perguntas ele não é relido. Desenhos com o arquivo salvo
                    no servidor são convertidos e lidos EM SEGUNDO PLANO:
                    pode sair da página que a leitura continua lá e fica
                    salva. Se uma etapa demorar, ela é repetida
                    automaticamente — não é preciso tocar de novo.
                  </p>
                ) : null}
                {analyzeError ? (
                  <p className="mt-3 flex items-start gap-2 text-sm text-[var(--fault)]">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden
                    />
                    {analyzeError}
                  </p>
                ) : null}
                {coverageNote ? (
                  <p className="mt-3 flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden
                    />
                    {coverageNote}
                  </p>
                ) : null}
                {docs.length === 0 && resumedDocs.length === 0 && !continuedNote ? (
                  <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
                    Sem desenho anexado, a IA responde com o conhecimento
                    geral de PCH/UHE e pedirá o caderno correto quando a
                    localização exata depender do projeto.
                  </p>
                ) : null}
              </div>
            </section>
          </div>

          {/* Right column: results */}
          <section aria-label="Resultado do diagnóstico" className="gsap-in">
            <div ref={resultTopRef} className="scroll-mt-24" />
            <div className="mb-3 flex items-center gap-2 px-1">
              <span
                aria-hidden="true"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--accent)] font-mono text-xs font-bold text-[var(--accent)]"
              >
                3
              </span>
              <h2 className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
                Passo 3 · Resultado do diagnóstico
              </h2>
            </div>
            {liveTurns.length > 0 ? (
              <div className="space-y-4">
                {[...liveTurns].reverse().map((turn) => (
                  <TurnView
                    key={turn.id}
                    turn={turn}
                    linkCtx={liveLinkCtx}
                    onOpenFolha={handleOpenFolha}
                    onOpenFolhaStandalone={handleOpenFolhaStandalone}
                    onOpenFolhaInTab={handleOpenFolhaInTab}
                    onDeleteDuplicate={
                      sessionId != null
                        ? (turnId) =>
                            deleteTurnMut.mutate({
                              session_id: sessionId,
                              turn_id: turnId,
                            })
                        : undefined
                    }
                    deletingDuplicate={
                      deleteTurnMut.isPending &&
                      deleteTurnMut.variables?.turn_id === turn.id
                    }
                    onExport={
                      sessionId != null
                        ? (t, format) =>
                            exportDiagnosis(
                              sessionId,
                              liveSessionTitle,
                              liveExportDocuments,
                              liveLinkCtx,
                              t,
                              format,
                            )
                        : undefined
                    }
                  />
                ))}
              </div>
            ) : !analyzing ? (
              <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 py-8">
                <ScanSearch
                  className="h-10 w-10 text-[var(--accent)]"
                  aria-hidden
                />
                <h2 className="mt-3 text-xl font-bold text-white">
                  Nenhum diagnóstico nesta sessão
                </h2>
                <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-[var(--dim)]">
                  <li>
                    Anexe o caderno de diagramas do painel (PDF) ou uma foto
                    do desenho em campo.
                  </li>
                  <li>
                    Descreva o alarme do supervisório ou o sintoma observado.
                  </li>
                  <li>
                    Receba a localização no desenho, o guia de medição com
                    multímetro (bornes e contatos NA/NF), o procedimento de
                    correção e os dados da peça (/ME e /RM).
                  </li>
                </ol>
                <p className="mt-5 flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2.5 text-xs leading-relaxed text-[var(--warn)]">
                  <HardHat className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  Antes de qualquer medição ou manobra, siga os procedimentos
                  de segurança da usina (NR-10): desenergize, bloqueie e
                  sinalize o circuito sempre que aplicável, e confirme os
                  intertravamentos antes de acionar chaves e disjuntores.
                </p>
              </div>
            ) : null}

            {sessionId != null &&
            (liveTurns.length > 0 ||
              (viewingIsLive && (viewing?.turns.length ?? 0) > 0)) ? (
              <ChatPanel key={sessionId} sessionId={sessionId} />
            ) : null}
          </section>
        </div>

        {/* Cópia offline de leitura (rodada 3, item 9) */}
        <section
          aria-label="Cópia offline de leitura"
          className="gsap-in mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
        >
          <div className="section-tick flex flex-wrap items-center gap-2 rounded-t-[var(--radius)] border-b border-[var(--border)] px-4 py-2.5">
            <WifiOff
              className="h-4 w-4 shrink-0 text-[var(--accent)]"
              aria-hidden
            />
            <h2 className="text-sm font-bold text-white">
              Cópia offline de leitura
            </h2>
            {offlineCopy ? (
              <span className="rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--warn)]">
                cópia offline · guardada em{" "}
                {formatDateTime(
                  offlineCopy.diagnosis?.savedAt ?? offlineCopy.updatedAt,
                )}
              </span>
            ) : null}
            {offlineCopy ? (
              <span className="ml-auto flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setOfflineOpen((v) => !v)}
                  aria-expanded={offlineOpen}
                  className="rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-3 py-1.5 text-sm font-bold text-[var(--accent)] hover:border-[var(--accent)]"
                >
                  {offlineOpen ? "Fechar cópia offline" : "Abrir cópia offline"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void clearOfflineCopy().then(() => {
                      setOfflineCopy(null);
                      setOfflineOpen(false);
                    });
                  }}
                  aria-label="Apagar a cópia offline guardada neste aparelho"
                  className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] px-3 py-1.5 text-sm font-semibold text-[var(--dim)] hover:border-[var(--fault)] hover:text-[var(--fault)]"
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                  Apagar cópia
                </button>
              </span>
            ) : null}
          </div>
          <div className="px-4 py-3">
            {serverUnreachable ? (
              <p className="mb-2 flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>
                  Sem resposta do servidor agora.{" "}
                  {offlineCopy
                    ? "A cópia offline abaixo é a leitura guardada neste aparelho — ela pode não refletir alterações posteriores."
                    : "Ainda não há cópia offline neste aparelho: abra um diagnóstico com conexão para guardá-la."}{" "}
                  Diagnóstico novo, leitura de caderno e conversa exigem
                  conexão.
                </span>
              </p>
            ) : null}
            <p className="text-xs leading-relaxed text-[var(--dim)]">
              {offlineCopy?.diagnosis
                ? `Último diagnóstico aberto guardado neste aparelho: sessão ${offlineCopy.diagnosis.sessionId} — “${offlineCopy.diagnosis.sessionTitle}”, com ${offlineCopy.folhas.length} ${offlineCopy.folhas.length === 1 ? "folha consultada" : "folhas consultadas"}. `
                : offlineCopy
                  ? `Folhas consultadas guardadas neste aparelho: ${offlineCopy.folhas.length}. Abra um diagnóstico para guardar também o texto dele. `
                  : "Ao abrir um diagnóstico e consultar folhas, uma cópia de leitura fica guardada neste aparelho. "}
              Ela abre aqui mesmo quando o servidor não responde. Limite
              honesto: se o aplicativo estiver fechado e sem nenhuma
              conexão, a abertura do próprio app depende do Muse — a cópia
              não promete isso. Gerar diagnóstico novo, ler caderno e
              conversar sempre exigem conexão.
            </p>
            {offlineNote ? (
              <p className="mt-2 text-xs font-semibold text-[var(--fault)]">
                {offlineNote}
              </p>
            ) : null}
            {offlineOpen && offlineCopy ? (
              <div className="mt-3 space-y-4">
                {offlineCopy.diagnosis ? (
                  <article className="rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--well)] px-4 py-3">
                    <p className="font-mono text-xs text-[var(--warn)]">
                      CÓPIA OFFLINE · guardada em{" "}
                      {formatDateTime(offlineCopy.diagnosis.savedAt)} ·
                      diagnóstico salvo em{" "}
                      {formatDateTime(
                        offlineCopy.diagnosis.diagnosisCreatedAt,
                      )}{" "}
                      · sessão {offlineCopy.diagnosis.sessionId}
                    </p>
                    <h3 className="mt-1.5 break-words text-sm font-bold text-white">
                      {offlineCopy.diagnosis.sessionTitle}
                    </h3>
                    <p className="mt-0.5 text-sm font-semibold text-[var(--text)]">
                      “{offlineCopy.diagnosis.question}”
                    </p>
                    {offlineCopy.diagnosis.documents.length > 0 ? (
                      <p className="mt-1 font-mono text-xs leading-relaxed text-[var(--dim)]">
                        {offlineCopy.diagnosis.documents
                          .map((d) => `${d.name} (${d.pageCount} pág.)`)
                          .join(" · ")}
                      </p>
                    ) : null}
                    <div className="md-report diag-report mt-2">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>
                        {normalizeDiagnosisMarkdown(
                          offlineCopy.diagnosis.markdown,
                        )}
                      </ReactMarkdown>
                    </div>
                  </article>
                ) : null}
                {offlineCopy.folhas.length > 0 ? (
                  <div className="space-y-3">
                    <h3 className="text-sm font-bold text-white">
                      Folhas consultadas guardadas
                    </h3>
                    {[...offlineCopy.folhas].reverse().map((f) => (
                      <figure
                        key={`${f.sessionId}:${f.documentId}:${f.page}`}
                        className="overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)]"
                      >
                        <img
                          src={`data:image/jpeg;base64,${f.dataBase64}`}
                          alt={`Folha guardada offline: ${f.docName}, página ${f.page}${f.shapes.length > 0 ? `, com ${f.shapes.length} marcações` : ""}`}
                          className="block w-full bg-white"
                          loading="lazy"
                        />
                        <figcaption className="px-3 py-2 font-mono text-xs leading-relaxed text-[var(--dim)]">
                          {f.docName} · sessão {f.sessionId} · página{" "}
                          {f.page}
                          {f.totalPages ? ` de ${f.totalPages}` : ""}
                          {f.shapes.length > 0
                            ? ` · ${f.shapes.length} marcações desenhadas`
                            : ""}{" "}
                          · guardada em {formatDateTime(f.savedAt)}
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs leading-relaxed text-[var(--dim)]">
                    Nenhuma folha consultada guardada ainda — abra uma folha
                    pelo link do diagnóstico, com conexão, e ela fica nesta
                    cópia.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </section>

        {/* History */}
        <section aria-label="Histórico de sessões" className="gsap-in mt-8">
          <div className="flex flex-wrap items-center gap-2">
            <History className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            <h2 className="text-base font-bold text-white">
              Histórico de sessões
            </h2>
            {sessionsQuery.data ? (
              <span className="font-mono text-xs text-[var(--dim)]">
                {historyFiltering
                  ? `${historyTotal} ${historyTotal === 1 ? "sessão encontrada" : "sessões encontradas"}`
                  : `${historyTotal} ${historyTotal === 1 ? "sessão" : "sessões"}`}
                {historySessions.length < historyTotal
                  ? ` · mostrando ${historySessions.length}`
                  : ""}
              </span>
            ) : null}
          </div>

          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dim)]"
                aria-hidden
              />
              <label htmlFor="history-search" className="sr-only">
                Buscar no histórico por alarme, painel ou desenho
              </label>
              <input
                id="history-search"
                type="search"
                value={historyQueryText}
                onChange={(e) => setHistoryQueryText(e.target.value)}
                {...FIELDS.listSessions.query}
                placeholder="Buscar por alarme, painel ou desenho…"
                className="w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] py-2.5 pl-9 pr-3 text-sm text-[var(--text)] placeholder:text-[var(--placeholder)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="history-health-filter" className="sr-only">
                Filtrar histórico por estado da leitura
              </label>
              <select
                id="history-health-filter"
                value={historyHealth}
                onChange={(e) =>
                  setHistoryHealth(
                    e.target.value as typeof historyHealth,
                  )
                }
                className="w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm font-semibold text-[var(--text)] focus:border-[var(--accent)] focus:outline-none sm:w-auto"
              >
                <option value="all">Todos os estados</option>
                <option value="complete">Leitura completa</option>
                <option value="reading">Leitura em andamento</option>
                <option value="failed">Falhou — tentar de novo</option>
                <option value="partial">Leitura parcial</option>
                <option value="pending">Sem leitura salva</option>
                <option value="duplicate">Com duplicado sem bloquear</option>
                <option value="empty">Sem desenho</option>
              </select>
            </div>
            {historyFiltering ? (
              <button
                type="button"
                onClick={() => {
                  setHistoryQueryText("");
                  setHistorySearch("");
                  setHistoryHealth("all");
                }}
                className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                Limpar busca e filtro
              </button>
            ) : null}
          </div>

          {sessionsQuery.isPending ? (
            <p className="mt-3 flex items-center gap-2 font-mono text-sm text-[var(--dim)]">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Carregando histórico…
            </p>
          ) : sessionsQuery.isError ? (
            <p className="mt-3 text-sm text-[var(--fault)]">
              Não foi possível carregar o histórico agora.
              {offlineCopy
                ? " A cópia offline de leitura, acima, continua disponível neste aparelho."
                : ""}
            </p>
          ) : sessionsQuery.data && historySessions.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--dim)]">
              {historyFiltering
                ? "Nenhuma sessão encontrada para esta busca/filtro. Limpe a busca ou escolha outro estado."
                : "Nenhuma sessão salva ainda. Os diagnósticos realizados ficam registrados aqui."}
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--border)] overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              {historySessions.map((s) => {
                // Melhoria 14: título exibido já desambiguado, quando
                // outra sessão da lista tem título quase idêntico.
                const titleSuffix = titleSuffixFor(s, historySessions);
                const shownTitle = titleSuffix
                  ? `${s.title} · ${titleSuffix}`
                  : s.title;
                return (
                <li key={s.id} className="flex items-stretch">
                  {confirmDeleteId === s.id ? (
                    <div className="min-w-0 flex-1 px-4 py-3">
                      <p className="break-words text-sm font-semibold text-white">
                        Excluir a sessão “{shownTitle}”?
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                        Apaga a sessão, os diagnósticos, a conversa e os
                        desenhos guardados nela. Não dá para desfazer.
                      </p>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => deleteMut.mutate(s.id)}
                          disabled={deleteMut.isPending}
                          className="rounded-[var(--radius-sm)] border border-[var(--fault)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-bold text-[var(--fault)] hover:bg-[var(--fault)] hover:text-white disabled:opacity-60"
                        >
                          {deleteMut.isPending
                            ? "Excluindo…"
                            : "Excluir sessão"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setViewingId(s.id)}
                        aria-label={`Abrir sessão: ${shownTitle}`}
                        aria-current={viewingId === s.id || undefined}
                        className={`min-w-0 flex-1 px-4 py-3 text-left hover:bg-[var(--surface-alt)] ${
                          viewingId === s.id
                            ? "bg-[var(--surface-alt)] shadow-[inset_3px_0_0_var(--accent)]"
                            : ""
                        }`}
                      >
                        {/* Melhoria 9: sem `truncate` — o título da sessão
                            quebra em quantas linhas precisar, para ser
                            lido inteiro também em 390px. Melhoria 14:
                            com título quase idêntico ao de outra sessão,
                            o sufixo "· dia, hora" entra na própria linha
                            do título, em mono névoa. */}
                        <span className="block break-words text-sm font-semibold leading-snug text-white">
                          {s.title}
                          {titleSuffix ? (
                            <span className="font-mono text-xs font-normal text-[var(--dim)]">
                              {" "}· {titleSuffix}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 block font-mono text-xs text-[var(--dim)]">
                          {formatDateTime(s.created_at)} ·{" "}
                          {s.document_count === 1
                            ? "1 desenho"
                            : `${s.document_count} desenhos`}{" "}
                          ·{" "}
                          {s.turn_count === 1
                            ? "1 diagnóstico"
                            : `${s.turn_count} diagnósticos`}
                        </span>
                        {s.documents.length > 0 ? (
                          <span className="mt-1 block break-words font-mono text-xs leading-relaxed text-[var(--dim)]">
                            {s.documents
                              .map((d) => `${d.name} (${d.page_count} pág.)`)
                              .join(" · ")}
                          </span>
                        ) : null}
                        <span className="mt-1.5 block">
                          <HealthBadge
                            kind={s.health_kind}
                            badge={s.health_badge}
                          />
                        </span>
                      </button>
                      {s.turn_count > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setViewingId(s.id);
                            setHistoryChatFocus(s.id);
                          }}
                          aria-label={`Conversar sobre esta sessão: ${shownTitle}`}
                          title="Conversar sobre o diagnóstico desta sessão"
                          className="flex w-11 shrink-0 items-center justify-center border-l border-[var(--border)] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                        >
                          <MessagesSquare className="h-4 w-4" aria-hidden />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(s.id)}
                        aria-label={`Excluir sessão: ${shownTitle}`}
                        className="flex w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </button>
                    </>
                  )}
                </li>
                );
              })}
            </ul>
          )}
          {sessionsQuery.hasNextPage ? (
            <button
              type="button"
              onClick={() => void sessionsQuery.fetchNextPage()}
              disabled={sessionsQuery.isFetchingNextPage}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm font-bold text-[var(--accent)] hover:border-[var(--accent)] disabled:opacity-60"
            >
              {sessionsQuery.isFetchingNextPage ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : null}
              {sessionsQuery.isFetchingNextPage
                ? "Carregando mais sessões…"
                : `Carregar mais sessões (${historySessions.length} de ${historyTotal})`}
            </button>
          ) : null}

          {viewingId != null ? (
            <div className="mt-4 rounded-[var(--radius)] border border-[var(--accent-dim)] bg-[var(--surface)]">
              <div className="section-tick flex flex-wrap items-center gap-2 rounded-t-[var(--radius)] border-b border-[var(--border)] bg-[var(--surface-alt)] px-4 py-3">
                {/* Melhoria 9: sem `truncate` — em telas estreitas o
                    título ocupa a linha inteira e quebra; os botões vão
                    para a linha de baixo (o contêiner já é flex-wrap). */}
                <h3 className="w-full min-w-0 break-words text-base font-bold leading-snug text-white sm:w-auto sm:flex-1">
                  {viewing?.session.title ?? "Sessão"}
                  {viewingTitleSuffix ? (
                    <span className="font-mono text-xs font-normal text-[var(--dim)]">
                      {" "}· {viewingTitleSuffix}
                    </span>
                  ) : null}
                </h3>
                {viewing && viewing.turns.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (viewingId != null) setHistoryChatFocus(viewingId);
                      historyChatRef.current?.scrollIntoView({
                        behavior: "smooth",
                        block: "start",
                      });
                    }}
                    className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-3 py-1.5 text-sm font-bold text-[var(--accent)] hover:border-[var(--accent)]"
                  >
                    <MessagesSquare className="h-4 w-4" aria-hidden />
                    Conversar
                  </button>
                ) : null}
                {!viewingIsLive && viewing ? (
                  <button
                    type="button"
                    onClick={() => void continueSession(viewing.session)}
                    className="rounded-[var(--radius-sm)] border border-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)]"
                  >
                    Continuar nesta sessão
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setViewingId(null)}
                  aria-label="Fechar visualização da sessão"
                  className="flex h-11 w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-white"
                >
                  <X className="h-5 w-5" aria-hidden />
                </button>
              </div>
              {viewingQuery.isPending ? (
                <p className="flex items-center gap-2 px-4 py-5 font-mono text-sm text-[var(--dim)]">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  Carregando sessão…
                </p>
              ) : viewingQuery.isError || !viewing ? (
                <p className="px-4 py-5 text-sm text-[var(--fault)]">
                  Não foi possível abrir esta sessão.
                </p>
              ) : (
                <div className="space-y-4 px-4 py-4">
                  {viewing.documents.length > 0 ? (
                    <ul className="space-y-2">
                      {viewing.documents.map((d) => (
                        <li
                          key={d.id}
                          className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--well)] px-3 py-2"
                        >
                          <p className="break-words font-mono text-xs text-[var(--dim)]">
                            {d.name} ·{" "}
                            {d.kind === "pdf"
                              ? `${d.page_count} pág.`
                              : "foto"}
                          </p>
                          <p className="mt-1.5">
                            <HealthBadge
                              kind={d.health_kind}
                              badge={d.health_badge}
                            />
                          </p>
                          {d.removable ? (
                            <DuplicateDocNote
                              detail={d.health_detail}
                              onRemove={() =>
                                deleteDuplicateDocMut.mutate({
                                  session_id: viewing.session.id,
                                  document_id: d.id,
                                })
                              }
                              removing={
                                deleteDuplicateDocMut.isPending &&
                                deleteDuplicateDocMut.variables
                                  ?.document_id === d.id
                              }
                            />
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {viewing.turns.length === 0 ? (
                    <p className="text-sm text-[var(--dim)]">
                      Esta sessão ainda não tem diagnósticos registrados.
                    </p>
                  ) : (
                    [...viewing.turns].reverse().map((turn) => (
                      <TurnView
                        key={turn.id}
                        turn={turn}
                        linkCtx={viewingLinkCtx}
                        onOpenFolha={handleOpenFolha}
                        onOpenFolhaStandalone={handleOpenFolhaStandalone}
                        onOpenFolhaInTab={handleOpenFolhaInTab}
                        onDeleteDuplicate={(turnId) =>
                          deleteTurnMut.mutate({
                            session_id: viewing.session.id,
                            turn_id: turnId,
                          })
                        }
                        deletingDuplicate={
                          deleteTurnMut.isPending &&
                          deleteTurnMut.variables?.turn_id === turn.id
                        }
                        onExport={(t, format) =>
                          exportDiagnosis(
                            viewing.session.id,
                            viewing.session.title,
                            viewing.documents.map((d) => ({
                              id: d.id,
                              name: d.name,
                              pageCount: d.page_count,
                            })),
                            viewingLinkCtx,
                            t,
                            format,
                          )
                        }
                      />
                    ))
                  )}
                  {viewing.turns.length > 0 ? (
                    <div ref={historyChatRef} className="scroll-mt-24">
                      {viewingIsLive ? (
                        <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--well)] px-4 py-3">
                          <h4 className="flex items-center gap-2 text-sm font-bold text-white">
                            <MessagesSquare
                              className="h-4 w-4 text-[var(--accent)]"
                              aria-hidden
                            />
                            Conversa sobre o diagnóstico
                          </h4>
                          <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                            Esta é a sessão aberta acima — a conversa dela,
                            com campo de envio, está logo abaixo dos
                            diagnósticos, no topo desta página.
                          </p>
                          {viewing.chat_messages.length > 0 ? (
                            <div className="mt-3 space-y-3">
                              {viewing.chat_messages.map((m) => (
                                <ChatMessageView key={m.id} message={m} />
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <>
                          <p className="flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--text)]">
                            <MessagesSquare
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]"
                              aria-hidden
                            />
                            Você pode conversar sobre este diagnóstico direto
                            daqui, sem precisar continuar a sessão: escreva
                            abaixo e a IA responde a partir deste diagnóstico
                            e desta conversa.
                          </p>
                          <ChatPanel
                            key={`history-${viewingId}`}
                            sessionId={viewingId as number}
                          />
                        </>
                      )}
                    </div>
                  ) : viewing.chat_messages.length > 0 ? (
                    <div>
                      <h4 className="flex items-center gap-2 text-sm font-bold text-white">
                        <MessagesSquare
                          className="h-4 w-4 text-[var(--accent)]"
                          aria-hidden
                        />
                        Conversa sobre o diagnóstico
                      </h4>
                      <div className="mt-3 space-y-3">
                        {viewing.chat_messages.map((m) => (
                          <ChatMessageView key={m.id} message={m} />
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
