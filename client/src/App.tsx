import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
Activity,
AlertTriangle,
Camera,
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
ScanSearch,
Send,
Trash2,
UploadCloud,
Wrench,
X,
Zap,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
isSupportedFile,
processFile,
type ProcessedFile,
} from "./pdf";

const FIELDS = actionFields<typeof Actions>();

type FocusKey = "multimetro" | "resolucao" | "localizacao" | "material";

type LiveTurn = ApiResponse<typeof api, "getSession">["turns"][number];
type ChatMessage = ApiResponse<
  typeof api,
  "listChatMessages"
>["messages"][number];

// Chat attachments: a field photo is a single page; a newly attached drawing
// (PDF) contributes only its first pages — the chat stays fast because it
// works from the saved diagnosis text, not a full re-read of the caderno.
const MAX_CHAT_ATTACHMENT_PAGES = 4;

const CHAT_SUGGESTIONS = [
  "Qual o valor esperado nesse borne?",
  "E se a medição der zero, qual o próximo passo?",
  "Pode detalhar o passo a passo da correção?",
];
type SessionSummary = ApiResponse<
  typeof api,
  "listSessions"
>["sessions"][number];

const MAX_IMAGES_PER_ANALYSIS = 20;
// Timeout fix (definitive): the analysis runs in stages orchestrated here —
// one server call per group of at most 2 pages (extractPages, telegraphic
// findings), then one text-only call that integrates everything
// (finalizeDiagnosis). Every stage is retried automatically with backoff; a
// 2-page stage that keeps failing is split into single pages; and the
// findings of completed stages are cached, so if an analysis is still
// interrupted, tapping "Diagnosticar falha" again RESUMES from the first
// unfinished stage instead of starting over.
const PAGES_PER_CALL = 2;
const STAGE_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [2000, 5000];

function isTimeoutError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return /timed out|timeout/i.test(raw);
}

function friendlyAnalyzeError(error: unknown, hasSavedProgress: boolean): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (isTimeoutError(error)) {
    return hasSavedProgress
      ? "Uma etapa demorou além do limite, mesmo após as tentativas automáticas. As páginas já lidas foram guardadas: toque em “Diagnosticar falha” para CONTINUAR de onde parou, sem reler o que já foi lido."
      : "A leitura demorou além do limite, mesmo após as tentativas automáticas. Toque em “Diagnosticar falha” para tentar de novo — as páginas são lidas em grupos pequenos justamente para evitar esse limite.";
  }
  if (/failed|network|fetch/i.test(raw)) {
    return hasSavedProgress
      ? "A análise foi interrompida por uma falha de comunicação com o serviço de IA. As páginas já lidas foram guardadas: verifique sua conexão e toque em “Diagnosticar falha” para continuar de onde parou."
      : "A análise foi interrompida por uma falha de comunicação com o serviço de IA. Verifique sua conexão e toque em “Diagnosticar falha” para tentar de novo.";
  }
  return `A análise falhou: ${raw} Toque em “Diagnosticar falha” para tentar novamente.`;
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
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

function TurnView({ turn }: { turn: LiveTurn }) {
  return (
    <article className="border border-[var(--border)] bg-[var(--surface)]">
      <div className="border-b border-[var(--border)] bg-[var(--surface-alt)] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-[var(--dim)]">
            {formatDateTime(turn.created_at)}
          </span>
          {turn.focus && FOCUS_LABELS[turn.focus] ? (
            <span className="border border-[var(--accent-dim)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-[var(--accent)]">
              {FOCUS_LABELS[turn.focus]}
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-sm font-semibold text-white">
          “{turn.question}”
        </p>
      </div>
      <div className="md-report px-4 py-4 sm:px-5">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>
          {turn.markdown}
        </ReactMarkdown>
      </div>
    </article>
  );
}

function formatTime(iso: string): string {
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
        className={`max-w-[88%] border px-3.5 py-2.5 sm:max-w-[80%] ${
          isUser
            ? "border-[var(--accent-dim)] bg-[#0d2b33]"
            : "border-[var(--border)] bg-[var(--surface-alt)]"
        }`}
      >
        <p className="font-mono text-[10px] uppercase tracking-wider text-[var(--dim)]">
          {isUser ? "Você" : "Especialista"} · {formatTime(message.created_at)}
        </p>
        {message.attachment_name ? (
          <p className="mt-1.5 flex items-center gap-1.5 border border-[var(--border)] bg-[#0c141b] px-2 py-1 font-mono text-[11px] text-[var(--accent)]">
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
              {message.content}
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
      queryClient.invalidateQueries({
        queryKey: ["listChatMessages", sessionId],
      });
      queryClient.invalidateQueries({ queryKey: ["getSession", sessionId] });
    },
    onError: (error) => {
      setInputError(
        /timed out|timeout/i.test(error.message)
          ? "A resposta demorou além do limite. Toque em enviar para tentar de novo — sua mensagem não foi perdida."
          : `Não foi possível enviar: ${error.message}`,
      );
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
      setAttachment(await processFile(file));
    } catch {
      setAttachError(
        `Não foi possível ler “${file.name}”. Verifique se o arquivo não está corrompido ou protegido por senha.`,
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
    setInputError(null);
    setPending({
      content: message,
      attachmentName: attachment?.name ?? null,
    });
    sendMut.mutate({
      session_id: sessionId,
      message,
      attachment: attachment
        ? {
            name: attachment.name,
            kind: attachment.kind,
            pages: attachment.pages
              .slice(0, MAX_CHAT_ATTACHMENT_PAGES)
              .map((p) => ({
                dataBase64: p.dataBase64,
                mimeType: p.mimeType as string,
                caption: p.caption,
              })),
          }
        : null,
    });
  }

  const attachmentTruncated =
    attachment != null &&
    attachment.kind === "pdf" &&
    attachment.pages.length > MAX_CHAT_ATTACHMENT_PAGES;

  return (
    <section
      aria-label="Conversa sobre o diagnóstico"
      className="mt-4 border border-[var(--border)] bg-[var(--surface)]"
    >
      <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-2.5">
        <MessagesSquare
          className="h-4 w-4 shrink-0 text-[var(--accent)]"
          aria-hidden
        />
        <h3 className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
          Conversa sobre o diagnóstico
        </h3>
      </div>
      <p className="border-b border-[var(--border)] px-4 py-2 text-xs leading-relaxed text-[var(--dim)]">
        Continue a discussão sobre esta falha: a IA responde a partir do
        diagnóstico já gerado e desta conversa — os desenhos originais não são
        relidos, por isso a resposta é rápida. Anexe uma foto de campo ou um
        novo desenho quando precisar mostrar algo novo.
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
                  className="border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-left text-xs text-[var(--dim)] hover:border-[var(--accent-dim)] hover:text-[var(--text)]"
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
              <div className="max-w-[88%] border border-[var(--accent-dim)] bg-[#0d2b33] px-3.5 py-2.5 opacity-80 sm:max-w-[80%]">
                <p className="font-mono text-[10px] uppercase tracking-wider text-[var(--dim)]">
                  Você · enviando…
                </p>
                {pending.attachmentName ? (
                  <p className="mt-1.5 flex items-center gap-1.5 border border-[var(--border)] bg-[#0c141b] px-2 py-1 font-mono text-[11px] text-[var(--accent)]">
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
          <div className="mb-2 flex items-center gap-2 border border-[var(--accent-dim)] bg-[#0c141b] px-3 py-2">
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
              <p className="font-mono text-[11px] text-[var(--dim)]">
                {attachment.kind === "pdf"
                  ? attachmentTruncated
                    ? `PDF · serão lidas as ${MAX_CHAT_ATTACHMENT_PAGES} primeiras páginas de ${attachment.pages.length}`
                    : `PDF · ${attachment.pages.length} página(s) serão lidas`
                  : "Foto pronta para enviar"}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setAttachment(null)}
              aria-label="Remover anexo"
              className="flex h-8 w-8 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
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
              className="flex h-11 w-11 items-center justify-center border border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent-dim)] hover:text-[var(--accent)] disabled:opacity-60"
            >
              {processingAttach ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
              ) : (
                <Paperclip className="h-5 w-5" aria-hidden />
              )}
            </button>
            {attachMenuOpen ? (
              <div className="absolute bottom-12 left-0 z-10 w-64 border border-[var(--border)] bg-[var(--surface-alt)] shadow-lg">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 px-3 py-3 text-left text-sm font-semibold text-[var(--text)] hover:bg-[#0d2b33]"
                >
                  <ImagePlus
                    className="h-5 w-5 shrink-0 text-[var(--accent)]"
                    aria-hidden
                  />
                  <span>
                    Anexar arquivo ou foto
                    <span className="block font-normal text-xs text-[var(--dim)]">
                      PDF ou imagem da galeria/arquivos
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="flex w-full items-center gap-2.5 border-t border-[var(--border)] px-3 py-3 text-left text-sm font-semibold text-[var(--text)] hover:bg-[#0d2b33]"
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
            className="min-w-0 flex-1 border border-[var(--border)] bg-[#0c141b] px-3 py-2.5 text-sm text-[var(--text)] placeholder:text-[#54707f] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={submitChat}
            disabled={sendMut.isPending || processingAttach}
            aria-label="Enviar mensagem"
            className="flex h-11 w-11 shrink-0 items-center justify-center bg-[var(--accent)] text-[#04222b] hover:bg-[#67e8f9] disabled:cursor-wait disabled:opacity-70"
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

export function App() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionIdRef = useRef<number | null>(null);
  const creatingRef = useRef<Promise<number> | null>(null);
  const resultTopRef = useRef<HTMLDivElement>(null);

  const [docs, setDocs] = useState<ProcessedFile[]>([]);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [continuedNote, setContinuedNote] = useState(false);
  const [processingFile, setProcessingFile] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [questionError, setQuestionError] = useState<string | null>(null);
  const [focus, setFocus] = useState<FocusKey | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const analysisRunRef = useRef(0);
  // Findings of completed extraction stages, keyed by a signature of the
  // analysis (session + question + focus + the exact page sequence). If a
  // run is interrupted, the next run with the same signature resumes from
  // the first unfinished stage instead of re-reading pages already read.
  const partialsCacheRef = useRef<{
    signature: string;
    byChunk: Map<number, string>;
  } | null>(null);
  const [liveTurns, setLiveTurns] = useState<LiveTurn[]>([]);
  const [viewingId, setViewingId] = useState<number | null>(null);

  const sessionsQuery = useQuery({
    queryKey: ["listSessions"],
    queryFn: () => api.listSessions({ limit: 50 }),
  });

  const viewingQuery = useQuery({
    queryKey: ["getSession", viewingId],
    queryFn: () => api.getSession({ session_id: viewingId ?? 0 }),
    enabled: viewingId != null,
  });

  const addDocumentsMut = useMutation({
    mutationFn: async (args: {
      session_id: number;
      documents: { name: string; kind: "pdf" | "image"; pageCount: number }[];
    }) => await api.addDocuments(args),
    onError: (error) => {
      setFileError(
        `Não foi possível registrar o desenho na sessão: ${error.message}`,
      );
    },
  });

  // Staged, self-healing analysis: one extractPages call per group of
  // PAGES_PER_CALL pages (telegraphic findings), then one text-only
  // finalizeDiagnosis call. Every stage retries automatically with backoff;
  // a 2-page stage that keeps failing is split into single-page calls (the
  // smallest, fastest call there is); completed stages are cached so an
  // interrupted run resumes from the first unfinished stage; and before
  // retrying a call that SAVES the turn, the session is checked so a turn
  // already saved by a lost response is never duplicated.
  async function runAnalysis(
    sid: number,
    q: string,
    activeFocus: FocusKey | null,
    images: { dataBase64: string; mimeType: string; caption: string }[],
  ) {
    const runId = ++analysisRunRef.current;
    const stillCurrent = () => analysisRunRef.current === runId;
    const runStartedAt = Date.now();
    setAnalyzing(true);
    setAnalyzeError(null);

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

    type PageImageArg = (typeof images)[number];

    // Reads one group of pages. First the whole group with retries; if the
    // group keeps failing, falls back to one page at a time.
    async function extractChunk(
      chunk: PageImageArg[],
      chunkIndex: number,
      chunkCount: number,
      from: number,
    ): Promise<string> {
      const baseArgs = {
        session_id: sid,
        question: q,
        focus: activeFocus,
        chunk_index: chunkIndex,
        chunk_count: chunkCount,
        total_pages: images.length,
      };
      try {
        const r = await tryStage(
          () =>
            api.extractPages({
              ...baseArgs,
              page_from: from,
              page_to: from + chunk.length - 1,
              images: chunk,
            }),
          () =>
            setProgress(
              `A leitura das páginas ${from}–${from + chunk.length - 1} demorou; tentando de novo…`,
            ),
        );
        return r.findings;
      } catch (e) {
        if (chunk.length < 2 || !stillCurrent()) throw e;
      }
      const parts: string[] = [];
      for (let i = 0; i < chunk.length; i++) {
        const page = chunk[i];
        if (!page) continue;
        setProgress(
          `Lendo a página ${from + i} de ${images.length} separadamente…`,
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
              `A leitura da página ${from + i} demorou; tentando de novo…`,
            ),
        );
        parts.push(r.findings);
        if (!stillCurrent()) throw new Error("Análise substituída por uma nova.");
      }
      return parts.join("\n");
    }

    try {
      let data: { turn_id: number; markdown: string; created_at: string };
      if (images.length === 0) {
        setProgress("Consultando o especialista…");
        data = await callSavingTurn(() =>
          api.analyzeFault({
            session_id: sid,
            question: q,
            focus: activeFocus,
          }),
        );
      } else {
        const chunks: (typeof images)[] = [];
        for (let i = 0; i < images.length; i += PAGES_PER_CALL) {
          chunks.push(images.slice(i, i + PAGES_PER_CALL));
        }
        // Resume support: findings of stages completed by an interrupted
        // run of this same analysis are reused, not re-read.
        const signature = [
          sid,
          q,
          activeFocus ?? "",
          images.length,
          ...images.map((im) => im.caption),
        ].join("|");
        if (partialsCacheRef.current?.signature !== signature) {
          partialsCacheRef.current = { signature, byChunk: new Map() };
        }
        const cache = partialsCacheRef.current.byChunk;
        const resumedStages = cache.size;
        const partials: string[] = [];
        let cursor = 0;
        for (let c = 0; c < chunks.length; c++) {
          const chunk = chunks[c] ?? [];
          const from = cursor + 1;
          const to = cursor + chunk.length;
          cursor = to;
          const cached = cache.get(c);
          if (cached != null) {
            partials.push(cached);
            continue;
          }
          setProgress(
            chunks.length > 1
              ? resumedStages > 0 && c === resumedStages
                ? `Retomando a leitura: páginas ${from}–${to} de ${images.length} (etapa ${c + 1} de ${chunks.length})…`
                : `Lendo páginas ${from}–${to} de ${images.length} (etapa ${c + 1} de ${chunks.length})…`
              : `Lendo as ${images.length} página(s) do desenho…`,
          );
          const findings = await extractChunk(chunk, c, chunks.length, from);
          if (!stillCurrent()) return;
          const entry = `--- Páginas ${from} a ${to} ---\n${findings}`;
          cache.set(c, entry);
          partials.push(entry);
        }
        setProgress("Integrando as páginas e montando o diagnóstico final…");
        data = await callSavingTurn(() =>
          api.finalizeDiagnosis({
            session_id: sid,
            question: q,
            focus: activeFocus,
            total_pages: images.length,
            partials,
          }),
        );
        partialsCacheRef.current = null;
      }
      if (!stillCurrent()) return;
      setLiveTurns((prev) => [
        ...prev,
        {
          id: data.turn_id,
          question: q,
          focus: activeFocus,
          markdown: data.markdown,
          created_at: data.created_at,
        },
      ]);
      setQuestion("");
      setFocus(null);
      setAnalyzeError(null);
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
      requestAnimationFrame(() => {
        resultTopRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
    } catch (error) {
      if (stillCurrent()) {
        const hasSavedProgress =
          (partialsCacheRef.current?.byChunk.size ?? 0) > 0;
        setAnalyzeError(friendlyAnalyzeError(error, hasSavedProgress));
      }
    } finally {
      if (stillCurrent()) {
        setAnalyzing(false);
        setProgress(null);
      }
    }
  }

  const deleteMut = useMutation({
    mutationFn: async (id: number) =>
      await api.deleteSession({ session_id: id }),
    onSuccess: (_data, id) => {
      if (viewingId === id) setViewingId(null);
      if (sessionIdRef.current === id) resetSession();
      queryClient.invalidateQueries({ queryKey: ["listSessions"] });
    },
    onError: (error) => {
      setFileError(`Não foi possível excluir a sessão: ${error.message}`);
    },
  });

  function resetSession() {
    analysisRunRef.current += 1;
    partialsCacheRef.current = null;
    setAnalyzing(false);
    setProgress(null);
    sessionIdRef.current = null;
    creatingRef.current = null;
    setSessionId(null);
    setDocs([]);
    setLiveTurns([]);
    setContinuedNote(false);
    setFocus(null);
    setAnalyzeError(null);
    setFileError(null);
  }

  async function ensureSession(
    initialDocs: { name: string; kind: "pdf" | "image"; pageCount: number }[],
  ): Promise<number> {
    if (sessionIdRef.current != null) return sessionIdRef.current;
    if (!creatingRef.current) {
      creatingRef.current = api
        .createSession({ documents: initialDocs })
        .then((r) => {
          sessionIdRef.current = r.session_id;
          setSessionId(r.session_id);
          return r.session_id;
        })
        .catch((e: unknown) => {
          creatingRef.current = null;
          throw e;
        });
    }
    return creatingRef.current;
  }

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setFileError(null);
    const processed: ProcessedFile[] = [];
    for (const file of Array.from(files)) {
      if (!isSupportedFile(file)) {
        setFileError(
          `“${file.name}” não é suportado. Envie PDF, JPG ou PNG.`,
        );
        continue;
      }
      setProcessingFile(file.name);
      try {
        processed.push(await processFile(file));
      } catch {
        setFileError(
          `Não foi possível ler “${file.name}”. Verifique se o arquivo não está corrompido ou protegido por senha.`,
        );
      }
    }
    setProcessingFile(null);
    if (processed.length === 0) return;
    setDocs((prev) => [...prev, ...processed]);
    const metas = processed.map((p) => ({
      name: p.name,
      kind: p.kind,
      pageCount: p.pageCount,
    }));
    try {
      if (sessionIdRef.current != null) {
        addDocumentsMut.mutate({
          session_id: sessionIdRef.current,
          documents: metas,
        });
      } else {
        await ensureSession(metas);
      }
    } catch {
      setFileError(
        "Os desenhos foram lidos, mas não foi possível registrar a sessão. Tente anexar novamente.",
      );
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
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
    setAnalyzeError(null);
    const activeFocus = focusOverride ?? focus;
    try {
      const sid = await ensureSession([]);
      const allPages = docs.flatMap((d) => d.pages);
      const images = allPages
        .slice(0, MAX_IMAGES_PER_ANALYSIS)
        .map((p) => ({
          dataBase64: p.dataBase64,
          mimeType: p.mimeType as string,
          caption: p.caption,
        }));
      await runAnalysis(sid, q, activeFocus, images);
    } catch {
      setAnalyzing(false);
      setProgress(null);
      setAnalyzeError(
        "Não foi possível iniciar a sessão de diagnóstico. Tente novamente.",
      );
    }
  }

  function handleQuickAction(key: FocusKey) {
    setFocus((prev) => (prev === key ? null : key));
    if (question.trim().length >= 3) {
      void submitAnalysis(key);
    }
  }

  function continueSession(s: SessionSummary) {
    resetSession();
    sessionIdRef.current = s.id;
    setSessionId(s.id);
    setContinuedNote(true);
    setViewingId(s.id);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const totalPages = docs.reduce((acc, d) => acc + d.pages.length, 0);
  const overImageLimit = totalPages > MAX_IMAGES_PER_ANALYSIS;
  const viewing = viewingQuery.data;
  const viewingIsLive = viewingId != null && viewingId === sessionId;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      {/* Console header */}
      <header className="sticky top-0 z-20 border-b border-[var(--border)] bg-[#0c1219]/95 pt-safe backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center gap-3 px-3 py-3 sm:px-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center border border-[var(--accent-dim)] bg-[var(--surface)]">
            <Zap className="h-5 w-5 text-[var(--accent)]" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-extrabold tracking-tight text-white">
              HydroDiag AI
            </h1>
            <p className="truncate font-mono text-[11px] uppercase tracking-wider text-[var(--dim)]">
              Diagnóstico eletromecânico · PCH/UHE
            </p>
          </div>
          <div className="hidden items-center gap-2 sm:flex">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--ok)]" />
            <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--dim)]">
              IA especialista ativa
            </span>
          </div>
          <button
            type="button"
            onClick={resetSession}
            className="flex shrink-0 items-center gap-1.5 border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent-dim)] hover:text-[var(--accent)]"
          >
            <Plus className="h-4 w-4" aria-hidden />
            Nova sessão
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-3 pb-12 sm:px-4">
        <div className="mt-4 lg:grid lg:grid-cols-[400px_1fr] lg:items-start lg:gap-5">
          {/* Left column: drawings + query */}
          <div className="space-y-4">
            {/* Upload box */}
            <section
              aria-label="Desenhos da sessão"
              className="border border-[var(--border)] bg-[var(--surface)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
                <h2 className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
                  Desenhos da sessão
                </h2>
                <span className="font-mono text-xs text-[var(--accent)]">
                  {docs.length} doc · {totalPages} pág.
                </span>
              </div>
              <div className="px-4 py-4">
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
                  className="flex cursor-pointer flex-col items-center gap-2 border border-dashed border-[var(--accent-dim)] bg-[#0c141b] px-4 py-5 text-center hover:border-[var(--accent)]"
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
                    Lendo páginas de {processingFile}…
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
                {continuedNote && docs.length === 0 ? (
                  <p className="mt-3 border border-[var(--warn)] bg-[#1d1808] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
                    Sessão retomada do histórico: o contexto das análises
                    anteriores será mantido. Anexe novamente os desenhos para
                    que a IA leia as páginas nesta nova consulta.
                  </p>
                ) : null}

                {docs.length > 0 ? (
                  <ul className="mt-4 space-y-3">
                    {docs.map((doc, di) => (
                      <li
                        key={`${doc.name}-${di}`}
                        className="border border-[var(--border)] bg-[#0c141b] px-3 py-2.5"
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
                            <p className="font-mono text-[11px] text-[var(--dim)]">
                              {doc.kind === "pdf"
                                ? `PDF · ${doc.pageCount} página(s)`
                                : "Foto de campo"}
                              {doc.truncated
                                ? ` · lendo as ${doc.pages.length} primeiras`
                                : ""}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeDoc(di)}
                            aria-label={`Remover ${doc.name}`}
                            className="flex h-8 w-8 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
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

                {overImageLimit ? (
                  <p className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-[var(--warn)]">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden
                    />
                    A IA lê até {MAX_IMAGES_PER_ANALYSIS} páginas por consulta
                    — serão enviadas as {MAX_IMAGES_PER_ANALYSIS} primeiras da
                    sequência anexada.
                  </p>
                ) : null}
              </div>
            </section>

            {/* Fault query box */}
            <section
              aria-label="Consulta de falha ou alarme"
              className="border border-[var(--border)] bg-[var(--surface)]"
            >
              <div className="border-b border-[var(--border)] px-4 py-2.5">
                <h2 className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
                  Consulta de falha / alarme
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
                  }}
                  rows={3}
                  {...FIELDS.analyzeFault.question}
                  placeholder="Ex.: Está sinalizando no supervisório baixa pressão de óleo na UHLM"
                  className="mt-2 w-full border border-[var(--border)] bg-[#0c141b] px-3 py-2.5 text-sm text-[var(--text)] placeholder:text-[#54707f] focus:border-[var(--accent)] focus:outline-none"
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
                      }}
                      className="border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1 text-left text-xs text-[var(--dim)] hover:border-[var(--accent-dim)] hover:text-[var(--text)]"
                    >
                      {ex}
                    </button>
                  ))}
                </div>

                <p className="mt-4 font-mono text-[11px] uppercase tracking-widest text-[var(--dim)]">
                  Consultas rápidas
                </p>
                <div className="mt-2 grid grid-cols-1 gap-2 min-[420px]:grid-cols-2">
                  {FOCUS_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const selected = focus === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleQuickAction(opt.key)}
                        className={`flex items-center gap-2 border px-3 py-2.5 text-left text-[13px] font-semibold leading-snug ${
                          selected
                            ? "border-[var(--accent)] bg-[#0d2b33] text-[var(--accent)]"
                            : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent-dim)]"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" aria-hidden />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => void submitAnalysis()}
                  disabled={analyzing}
                  className="mt-4 flex w-full items-center justify-center gap-2 bg-[var(--accent)] px-4 py-3 text-base font-extrabold text-[#04222b] hover:bg-[#67e8f9] disabled:cursor-wait disabled:opacity-70"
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
                    As páginas são lidas em grupos de {PAGES_PER_CALL} para o
                    diagnóstico não estourar o tempo limite. Se uma etapa
                    demorar, ela é repetida automaticamente — não é preciso
                    tocar de novo.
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
                {docs.length === 0 && !continuedNote ? (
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
          <section aria-label="Resultado do diagnóstico" className="mt-4 lg:mt-0">
            <div ref={resultTopRef} className="scroll-mt-24" />
            {analyzing ? (
              <div className="flex items-center gap-3 border border-[var(--accent-dim)] bg-[var(--surface)] px-4 py-4">
                <Loader2
                  className="h-5 w-5 shrink-0 animate-spin text-[var(--accent)]"
                  aria-hidden
                />
                <p className="font-mono text-sm text-[var(--accent)]">
                  {progress ??
                    "Lendo as páginas, rastreando barramentos e referências cruzadas…"}
                </p>
              </div>
            ) : null}

            {liveTurns.length > 0 ? (
              <div className="space-y-4">
                {[...liveTurns].reverse().map((turn) => (
                  <TurnView key={turn.id} turn={turn} />
                ))}
              </div>
            ) : !analyzing ? (
              <div className="border border-[var(--border)] bg-[var(--surface)] px-5 py-8">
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
                <p className="mt-5 flex items-start gap-2 border border-[#4a3a10] bg-[#1d1808] px-3 py-2.5 text-xs leading-relaxed text-[var(--warn)]">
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

        {/* History */}
        <section aria-label="Histórico de sessões" className="mt-8">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-[var(--accent)]" aria-hidden />
            <h2 className="font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
              Histórico de sessões
            </h2>
            {sessionsQuery.data ? (
              <span className="font-mono text-xs text-[var(--dim)]">
                {sessionsQuery.data.sessions.length}
              </span>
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
            </p>
          ) : sessionsQuery.data && sessionsQuery.data.sessions.length === 0 ? (
            <p className="mt-3 text-sm text-[var(--dim)]">
              Nenhuma sessão salva ainda. Os diagnósticos realizados ficam
              registrados aqui.
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {sessionsQuery.data?.sessions.map((s) => (
                <li key={s.id} className="flex items-stretch">
                  <button
                    type="button"
                    onClick={() => setViewingId(s.id)}
                    aria-label={`Abrir sessão: ${s.title}`}
                    className="min-w-0 flex-1 px-4 py-3 text-left hover:bg-[var(--surface-alt)]"
                  >
                    <span className="block truncate text-sm font-semibold text-white">
                      {s.title}
                    </span>
                    <span className="mt-0.5 block font-mono text-[11px] text-[var(--dim)]">
                      {formatDateTime(s.created_at)} · {s.document_count}{" "}
                      desenho(s) · {s.turn_count} diagnóstico(s)
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteMut.mutate(s.id)}
                    aria-label={`Excluir sessão: ${s.title}`}
                    className="flex w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-[var(--fault)]"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {viewingId != null ? (
            <div className="mt-4 border border-[var(--accent-dim)] bg-[var(--surface)]">
              <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--surface-alt)] px-4 py-3">
                <h3 className="min-w-0 flex-1 truncate text-base font-bold text-white">
                  {viewing?.session.title ?? "Sessão"}
                </h3>
                {!viewingIsLive && viewing ? (
                  <button
                    type="button"
                    onClick={() => continueSession(viewing.session)}
                    className="border border-[var(--accent)] px-3 py-1.5 text-sm font-semibold text-[var(--accent)] hover:bg-[#0d2b33]"
                  >
                    Continuar nesta sessão
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setViewingId(null)}
                  aria-label="Fechar visualização da sessão"
                  className="flex h-9 w-9 items-center justify-center text-[var(--dim)] hover:text-white"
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
                    <div className="flex flex-wrap gap-1.5">
                      {viewing.documents.map((d) => (
                        <span
                          key={d.id}
                          className="border border-[var(--border)] bg-[#0c141b] px-2 py-1 font-mono text-[11px] text-[var(--dim)]"
                        >
                          {d.name} ·{" "}
                          {d.kind === "pdf"
                            ? `${d.page_count} pág.`
                            : "foto"}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {viewing.turns.length === 0 ? (
                    <p className="text-sm text-[var(--dim)]">
                      Esta sessão ainda não tem diagnósticos registrados.
                    </p>
                  ) : (
                    [...viewing.turns]
                      .reverse()
                      .map((turn) => <TurnView key={turn.id} turn={turn} />)
                  )}
                  {viewing.chat_messages.length > 0 ? (
                    <div>
                      <h4 className="flex items-center gap-2 font-mono text-xs font-semibold uppercase tracking-widest text-[var(--dim)]">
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
