import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Download,
  Eraser,
  FileText,
  Hand,
  HelpCircle,
  Info,
  Loader2,
  Maximize,
  Shapes,
  SlidersHorizontal,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api } from "./api";
import {
  ANNOT_COLORS,
  AnnotationSaveQueue,
  ANNOT_TEXT_MAX,
  DEFAULT_ANNOT_COLOR,
  annotStrokeWidth,
  annotTextFontSize,
  arrowHead,
  clampShapeDelta,
  clampTextTopLeft,
  ellipseGeom,
  exportAnnotatedPng,
  renderAnnotatedJpegBase64,
  pushUndoSnapshot,
  sanitizeAnnotShapes,
  rectGeom,
  resizedShape,
  shapeHandleAt,
  shapeHandles,
  shapeIndexAt,
  shapeIsMeaningful,
  syncAnnotationPageState,
  textBoxGeom,
  textShapeIndexAt,
  type AnnotShape,
  type AnnotTool,
  type ShapeHandleId,
} from "./annotations";
import { OfflineFolhaSaveQueue, saveOfflineFolha } from "./offline";
import {
  folhaHash,
  readStashedFolha,
  readStashedFolhaMeta,
} from "./folha";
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
  VIEWER_TUNING_RANGES,
  type ViewerTuning,
} from "./viewerTuning";

// Full-page viewer for ONE folha of a session's caderno, opened in a new
// tab from a page/folha link inside a diagnosis (route:
// #/folha?s=<sessão>&d=<documento>&p=<página>).
//
// Image sources, in order:
//  1. the getDocumentPageImage server action — the PRIMARY source, so
//     a fresh tab opened straight from the link (left click, or right
//     click → "abrir em nova aba") works on its own, with nothing
//     carried over from the diagnosis tab. The action answers from the
//     DURABLE stored page image (document_page_images — saved when the
//     page was converted during the background reading, or by the
//     page-image backfill for cadernos read before that store existed)
//     with no on-the-fly render; only a page with no stored image falls
//     back to rendering from the file bytes kept on the server (the
//     2026-12-08 retention policy), and that render is then stored;
//  2. the localStorage stash written by the diagnosis tab at click
//     time (the page images the browser already held for the live
//     session) — a LAST RESORT for a page the server does not hold,
//     never the mechanism the open depends on.
// When neither has the page — the case of a caderno attached before the
// retention policy, whose bytes were deleted when its reading finished,
// and which therefore has neither stored images nor a stored file —
// the viewer shows a clear message instead of inventing an image, and
// never triggers a re-reading.

type ViewerState = {
  page: number;
  status: "loading" | "preparing" | "ready" | "unavailable" | "error";
  image: string | null;
  docName: string | null;
  totalPages: number | null;
};

// An open text-note editor: the note being typed (new, editIndex null)
// or edited (editIndex = its position in the shapes list). (x, y) is
// the note's top-left in IMAGE coordinates; (left, top, fontSize) is
// where the input sits on screen, computed when the editor opens from
// the image's bounding rect — so the words are typed at the size they
// will have on the folha. `session` identifies the open editor so a
// late blur from a previous one cannot commit the wrong note.
type TextEditState = {
  session: number;
  x: number;
  y: number;
  value: string;
  color: string;
  editIndex: number | null;
  left: number;
  top: number;
  fontSize: number;
};

// One annotation shape as SVG elements, in image pixel coordinates
// (the overlay's viewBox is the image's natural size).
function ShapeSvg({
  shape,
  naturalWidth,
}: {
  shape: AnnotShape;
  naturalWidth: number;
}) {
  const sw = annotStrokeWidth(naturalWidth);
  if (shape.kind === "text") {
    const label = shape.text ?? "";
    const g = textBoxGeom(label, naturalWidth);
    return (
      <g>
        <rect
          x={shape.x1}
          y={shape.y1}
          width={g.w}
          height={g.h}
          rx={g.fontSize * 0.2}
          fill="rgba(10, 15, 20, 0.55)"
        />
        <text
          x={shape.x1 + g.padX}
          y={shape.y1 + g.padY}
          fill={shape.color}
          fontSize={g.fontSize}
          fontWeight={700}
          dominantBaseline="hanging"
          style={{
            fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
          }}
        >
          {label}
        </text>
      </g>
    );
  }
  if (shape.kind === "rect") {
    const r = rectGeom(shape);
    return (
      <rect
        x={r.x}
        y={r.y}
        width={r.w}
        height={r.h}
        fill="none"
        stroke={shape.color}
        strokeWidth={sw}
      />
    );
  }
  if (shape.kind === "ellipse") {
    const e = ellipseGeom(shape);
    return (
      <ellipse
        cx={e.cx}
        cy={e.cy}
        rx={e.rx}
        ry={e.ry}
        fill="none"
        stroke={shape.color}
        strokeWidth={sw}
      />
    );
  }
  const head = arrowHead(shape, naturalWidth);
  return (
    <g>
      <line
        x1={shape.x1}
        y1={shape.y1}
        x2={shape.x2}
        y2={shape.y2}
        stroke={shape.color}
        strokeWidth={sw}
        strokeLinecap="round"
      />
      <polygon
        points={`${shape.x2},${shape.y2} ${head.lx},${head.ly} ${head.rx},${head.ry}`}
        fill={shape.color}
      />
    </g>
  );
}

// The selection overlay of the SELECTED drawn shape: a dashed
// bounding box plus a filled square on each resize handle (bbox
// corners for ellipse/rect, endpoints for an arrow — see
// annotations.ts). `handleSize` is in image pixels, sized by the
// viewer from the current display scale so the squares stay a
// constant, grabbable size on screen at any zoom. Purely visual:
// the overlay is pointer-events-none and the resize grab is hit
// tested in the view's pointer handlers, like every other gesture.
function SelectionSvg({
  shape,
  naturalWidth,
  handleSize,
}: {
  shape: AnnotShape;
  naturalWidth: number;
  handleSize: number;
}) {
  const r = rectGeom(shape);
  const pad = handleSize * 0.35;
  return (
    <g>
      <rect
        x={r.x - pad}
        y={r.y - pad}
        width={r.w + pad * 2}
        height={r.h + pad * 2}
        fill="none"
        stroke="#22d3ee"
        strokeWidth={Math.max(1.5, naturalWidth / 700)}
        strokeDasharray={`${handleSize * 0.55} ${handleSize * 0.35}`}
      />
      {shapeHandles(shape).map((h) => (
        <rect
          key={h.id}
          x={h.x - handleSize / 2}
          y={h.y - handleSize / 2}
          width={handleSize}
          height={handleSize}
          fill="#22d3ee"
          stroke="#062830"
          strokeWidth={handleSize * 0.14}
        />
      ))}
    </g>
  );
}

// Disabled look (Design 2 da auditoria): a disabled toolbar button
// must read as "off", never as "broken" — the old disabled:opacity-40
// ghosted the whole button (label included) into a faint smudge.
// The readable state keeps the label at full strength in névoa on
// the recessed well, with the border muted: clearly unavailable,
// still perfectly legible. Two flavours, same look:
//   TOOLBAR_OFF       — native `disabled` (loading states: tools,
//                       swatches, Salvar como foto);
//   TOOLBAR_OFF_ARIA  — `aria-disabled` buttons (Anterior/Próxima,
//                       zoom −/+, Ajustar à tela, Desfazer, Limpar):
//                       these stay focusable and clickable so a tap
//                       can EXPLAIN why they are off (see
//                       showDisabledHint below) instead of silently
//                       doing nothing.
const TOOLBAR_OFF =
  "disabled:cursor-not-allowed disabled:border-[var(--border)] disabled:bg-[var(--well)] disabled:text-[var(--dim)] disabled:hover:border-[var(--border)] disabled:hover:bg-[var(--well)] disabled:hover:text-[var(--dim)]";
const TOOLBAR_OFF_ARIA =
  "aria-disabled:cursor-not-allowed aria-disabled:border-[var(--border)] aria-disabled:bg-[var(--well)] aria-disabled:text-[var(--dim)] aria-disabled:hover:border-[var(--border)] aria-disabled:hover:bg-[var(--well)] aria-disabled:hover:text-[var(--dim)]";

// Tooltips of the annotation tools (Design 3 da auditoria): each
// tool button explains itself on hover/focus, in one short line.
const TOOL_TITLES: Record<AnnotTool, string> = {
  move: "Mover: arrastar desloca a folha; sobre uma forma ou um texto, o arraste move a marcação",
  ellipse: "Círculo: arraste sobre a folha para desenhar um círculo de marcação",
  rect: "Retângulo: arraste sobre a folha para desenhar um retângulo de marcação",
  arrow: "Seta: arraste sobre a folha para desenhar uma seta de marcação",
  text: "Texto: toque na folha para escrever uma observação",
};

export function FolhaViewer({
  sessionId,
  documentId,
  initialPage,
  onClose,
}: {
  sessionId: number;
  documentId: number;
  initialPage: number;
  // When the viewer was opened INSIDE the diagnosis tab (the
  // blob:-mode open path — see handleOpenFolhaInTab in App), the
  // button becomes "Voltar ao diagnóstico" and calls this instead
  // of window.close(), which does nothing on a tab this tab never
  // opened. Undefined keeps the old behaviour: a fresh viewer tab
  // closes itself.
  onClose?: () => void;
}) {
  const meta = readStashedFolhaMeta(sessionId, documentId);
  const [state, setState] = useState<ViewerState>({
    page: initialPage,
    status: "loading",
    image: null,
    docName: meta?.name ?? null,
    totalPages: meta?.total ?? null,
  });
  const loadSeqRef = useRef(0);
  // Manual retry of the page fetch (error/unavailable panels): bumping
  // this re-runs the load effect for the same page.
  const [reloadKey, setReloadKey] = useState(0);

  // Pan & zoom of the folha image: transform state on top of the fit
  // layout (see panzoom.ts). pzRef mirrors the state for the native
  // wheel listener, which must never let the page scroll instead.
  const viewRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const pzRef = useRef<PanZoom>(PAN_ZOOM_FIT);
  const [pz, setPzState] = useState<PanZoom>(PAN_ZOOM_FIT);
  // Size of the folha viewport (the area left for the sheet under the
  // header), tracked by a ResizeObserver below: the fit layout sizes
  // the sheet to fit ENTIRELY inside this box (largura E altura), so
  // the whole folha is on screen at once — the "ajuste fino" the
  // operator asked for on the phone (2026-12-09), where the old
  // fit-to-width layout left the sheet taller than the visible area
  // and its top slid under the tall sticky header when scrolling.
  const [viewSize, setViewSize] = useState<{ w: number; h: number } | null>(
    null,
  );
  // The current fit state (scale 1, sheet centred in the viewport),
  // recomputed whenever the viewport or the sheet's size changes;
  // resetPz returns to it. PAN_ZOOM_FIT until both sizes are known.
  const fitRef = useRef<PanZoom>(PAN_ZOOM_FIT);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    tx: number;
    ty: number;
  } | null>(null);

  // Two-finger pinch zoom (mobile): the page disables the browser's
  // own pinch (user-scalable=no in index.html) and there is no mouse
  // wheel on a phone, so zoom on touch devices is this gesture. While
  // two pointers are down, pan/draw pause and the scale follows the
  // finger distance around the gesture midpoint, through the same
  // clampPanZoom/zoomPanZoomAt math as the wheel. `pinched` marks a
  // gesture that actually had two fingers down; the finger left down
  // when it ends stays ignored (pinchIgnoreRef) until it lifts, so
  // the pinch does not turn into a sudden drag.
  const pinchRef = useRef<{
    pointers: Map<number, { x: number; y: number }>;
    startDist: number;
    startPz: PanZoom;
    pinched: boolean;
  } | null>(null);
  const pinchIgnoreRef = useRef<number | null>(null);

  // The running "Ajustar à tela" glide (Design 5): setPz cancels it,
  // so any direct gesture (wheel, drag, zoom buttons, page change)
  // takes over instantly and the animation never fights the hand.
  const pzTweenRef = useRef<{ cancel: () => void } | null>(null);
  const cancelPzTween = () => {
    pzTweenRef.current?.cancel();
    pzTweenRef.current = null;
  };
  const setPz = (next: PanZoom) => {
    cancelPzTween();
    pzRef.current = next;
    setPzState(next);
  };
  const resetPz = () => setPz(fitRef.current);
  // "Ajustar à tela" as a GLIDE (Design 5): ~320 ms ease-out from the
  // current view back to the fit state, instead of the instant jump.
  // Under prefers-reduced-motion — or when already at fit — it sets
  // the fit state directly. The tween writes pzRef/setPzState itself
  // (never setPz, which would cancel it on the first frame).
  const resetPzSmooth = () => {
    const to = fitRef.current;
    const from = pzRef.current;
    if (
      panZoomAtFit(from, to) ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setPz(to);
      return;
    }
    cancelPzTween();
    pzTweenRef.current = animatePanZoom({
      from,
      to,
      durationMs: tuningRef.current.fitDurationMs,
      requestFrame: (cb) => window.requestAnimationFrame(cb),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      onFrame: (frame) => {
        pzRef.current = frame;
        setPzState(frame);
      },
    });
  };
  useEffect(() => cancelPzTween, []);

  // Ajustes finos (Design 6 da auditoria): calibração ao vivo do
  // PAN/zoom — passo do zoom, sensibilidade da roda, duração do
  // deslize do ajuste, passo das setas e limites do zoom. O estado
  // vive aqui; tuningRef espelha para os ouvintes nativos (roda,
  // teclado) ligados uma vez só; cada mudança é salva em
  // localStorage, de onde a aba avulsa da folha lê os mesmos valores
  // (viewerTuning.ts). Os padrões são o comportamento de sempre.
  const [tuning, setTuningState] = useState<ViewerTuning>(() =>
    loadViewerTuning(),
  );
  const tuningRef = useRef(tuning);
  const [showTuning, setShowTuning] = useState(false);
  const tuningLimits = (): PanZoomLimits => ({
    min: tuningRef.current.minZoom,
    max: tuningRef.current.maxZoom,
  });
  const setTuning = (next: ViewerTuning) => {
    tuningRef.current = next;
    setTuningState(next);
    saveViewerTuning(next);
    // Uma vista ampliada além de um limite recém-estreitado volta ao
    // limite na hora, em vez de ficar num zoom que o painel proíbe.
    const view = viewRef.current;
    const img = imgRef.current;
    if (view && img) {
      const clamped = clampPanZoom(
        pzRef.current,
        view.clientWidth,
        view.clientHeight,
        img.offsetWidth,
        img.offsetHeight,
        { min: next.minZoom, max: next.maxZoom },
      );
      if (clamped.scale !== pzRef.current.scale) setPz(clamped);
    }
  };

  // Why an aria-disabled button is off (Design 2): tapping Anterior
  // on page 1 (or Desfazer with an empty stack) shows the reason in
  // a status line under the compact bar for a few seconds, instead
  // of the tap silently doing nothing — on touch there is no hover
  // tooltip to explain it. The same reason is the button's `title`
  // while it is off, for the mouse.
  const [disabledHint, setDisabledHint] = useState<string | null>(null);
  const disabledHintTimerRef = useRef<number | null>(null);
  const showDisabledHint = (reason: string) => {
    setDisabledHint(reason);
    if (disabledHintTimerRef.current != null) {
      window.clearTimeout(disabledHintTimerRef.current);
    }
    disabledHintTimerRef.current = window.setTimeout(() => {
      disabledHintTimerRef.current = null;
      setDisabledHint(null);
    }, 4500);
  };
  useEffect(
    () => () => {
      if (disabledHintTimerRef.current != null) {
        window.clearTimeout(disabledHintTimerRef.current);
      }
    },
    [],
  );
  // Zoom −/+ (melhoria 5): botões na barra e teclas +/−/0 — amplia a
  // partir do CENTRO da folha, para quem não tem roda do mouse nem
  // pinça (teclado, trackpad sem scroll, celular com mouse, etc.).
  const zoomBy = (factor: number) => {
    const view = viewRef.current;
    const img = imgRef.current;
    if (!view || !img) return;
    // Clicar no botão desfoca a caixa de texto aberta, e o blur dela
    // confirma a nota antes do zoom — o editor nunca fica flutuando.
    setPz(
      zoomPanZoomAt(
        pzRef.current,
        view.clientWidth / 2,
        view.clientHeight / 2,
        factor,
        view.clientWidth,
        view.clientHeight,
        img.offsetWidth,
        img.offsetHeight,
        tuningLimits(),
      ),
    );
  };
  const zoomIn = () => zoomBy(tuningRef.current.zoomStep);
  const zoomOut = () => zoomBy(1 / tuningRef.current.zoomStep);

  // Shared tail of pointerup/pointercancel for the pinch gesture:
  // drops the lifted pointer from the tracking map and reports
  // whether it belonged to a pinch — the caller then skips its
  // drag/draw handling, since the pinch already owned the gesture.
  const releasePinchPointer = (e: { pointerId: number }): boolean => {
    const pinch = pinchRef.current;
    if (!pinch || !pinch.pointers.has(e.pointerId)) return false;
    pinch.pointers.delete(e.pointerId);
    if (pinch.pinched) {
      if (pinch.pointers.size === 1) {
        // One finger left: it stays ignored until it lifts, so the
        // pinch does not turn into a sudden drag.
        const [left] = [...pinch.pointers.keys()];
        pinchIgnoreRef.current = left ?? null;
      } else if (pinch.pointers.size === 0) {
        pinchRef.current = null;
        pinchIgnoreRef.current = null;
      }
      dragRef.current = null;
      drawRef.current = null;
      textDragRef.current = null;
      shapeDragRef.current = null;
      resizeRef.current = null;
      dragStartRef.current = null;
      setDraft(null);
      setDragging(false);
      return true;
    }
    if (pinch.pointers.size === 0) pinchRef.current = null;
    return false;
  };

  // Shape annotations (study markings) on the folha. Shapes live in
  // IMAGE pixel coordinates and are rendered in an SVG overlay whose
  // viewBox is the image's natural size, inside the same pan/zoom
  // transform as the image — so they stay glued to the drawing under
  // pan and zoom (see annotations.ts). The draft is the shape being
  // dragged right now; it is committed on pointer up.
  const [tool, setTool] = useState<AnnotTool>("move");
  const [annotColor, setAnnotColor] = useState<string>(DEFAULT_ANNOT_COLOR);
  const [shapes, setShapes] = useState<AnnotShape[]>([]);
  const [draft, setDraft] = useState<AnnotShape | null>(null);
  const [natSize, setNatSize] = useState<{ w: number; h: number } | null>(
    null,
  );
  const [savingPhoto, setSavingPhoto] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const drawRef = useRef<{ pointerId: number } | null>(null);
  // Dragging a PLACED text note along the folha (the Mover tool, or
  // the Texto tool pressing on an existing note): the note's index
  // in the shapes list and the grab offset (pointer position in
  // image coordinates minus the note's top-left), so the box
  // follows the pointer without jumping to centre on it. The
  // note's new top-left is written into the shapes list on every
  // move (clamped to the folha by clampTextTopLeft), so pan/zoom
  // and the photo export see the moved note like any other shape.
  const textDragRef = useRef<{
    pointerId: number;
    index: number;
    grabDx: number;
    grabDy: number;
  } | null>(null);
  // Dragging a PLACED drawn shape (ellipse, rect or arrow) along the
  // folha — the counterpart of the text-note drag above: the shape's
  // index, the pointer position (image coordinates) where the grab
  // started and the shape's ORIGINAL corners. Every move translates
  // the original corners by the pointer's displacement (clamped by
  // clampShapeDelta so the whole shape stays on the folha) and
  // writes the result into the shapes list, so pan/zoom and the
  // photo export see the moved shape like any other.
  const shapeDragRef = useRef<{
    pointerId: number;
    index: number;
    startX: number;
    startY: number;
    orig: AnnotShape;
  } | null>(null);
  // The SELECTED drawn shape (ellipse, rect or arrow) and its
  // resize gesture. A press that grabs a shape selects it (and a
  // freshly drawn shape is selected on commit), so its resize
  // handles stay on screen after the drop; pressing a handle starts
  // a resize instead of a move. The resize rewrites the shape's
  // corners from its ORIGINAL geometry on every move (via
  // resizedShape), and the whole gesture is ONE undo step through
  // the same dragStartRef/pushDragUndo path as a move drag.
  const [selected, setSelected] = useState<number | null>(null);
  const resizeRef = useRef<{
    pointerId: number;
    index: number;
    handle: ShapeHandleId;
    orig: AnnotShape;
  } | null>(null);
  // Mirror of `shapes` for the synchronous readers (the text editor's
  // commit and the photo export run inside event handlers that must
  // see the list as it is NOW, not as the last render left it).
  const shapesRef = useRef<AnnotShape[]>([]);
  useEffect(() => {
    shapesRef.current = shapes;
  }, [shapes]);
  const applyShapes = (next: AnnotShape[]) => {
    shapesRef.current = next;
    setShapes(next);
  };

  // Undo history (operator request 2026-12-09: Ctrl+Z desfaz as 10
  // últimas alterações): a stack of snapshots of the shapes list,
  // one pushed BEFORE each committed change — a shape drawn, a note
  // committed/edited/removed, a drag dropped, a Limpar. Ctrl+Z and
  // the Desfazer button pop the newest snapshot back into place.
  // undoCount mirrors the stack depth for the button's disabled
  // state (after a Limpar the list is empty but undo must stay
  // available). Drags snapshot the list when the grab STARTS
  // (dragStartRef) and push it when the drop lands, so one drag is
  // ONE undo step however many moves it took.
  const undoStackRef = useRef<AnnotShape[][]>([]);
  const [undoCount, setUndoCount] = useState(0);
  // Per-page persistence (impacto 2 — 2026-12-09; servidor na rodada
  // 2, item 5): marcações NÃO são apagadas ao trocar de página nem ao
  // sair do visualizador. Cada página guarda suas formas e seu
  // histórico de desfazer nestes mapas; Anterior/Próxima salva a
  // página atual e restaura a de destino, e o estado final de cada
  // página é persistido no servidor (ver annotLoadedRef abaixo).
  // "Salvar como foto" é só exportação.
  const shapesByPageRef = useRef<Map<number, AnnotShape[]>>(new Map());
  const undoByPageRef = useRef<Map<number, AnnotShape[][]>>(new Map());
  const [annotatedPages, setAnnotatedPages] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  // Persistência no servidor (rodada 2, item 5): as marcações são
  // guardadas por sessão/documento/página e restauradas ao reabrir.
  // Trava de segurança: NENHUM salvamento sai antes de o carregamento
  // terminar — salvar a lista vazia inicial apagaria as marcações
  // guardadas. Se o carregamento falhar, nada é salvo por cima do
  // estado desconhecido do servidor; a tela avisa e oferece tentar
  // de novo. Páginas marcadas antes de o carregamento voltar são
  // mantidas (o trabalho do operador vence) e salvas em seguida.
  const annotLoadedRef = useRef(false);
  const [annotLoadFailed, setAnnotLoadFailed] = useState(false);
  const [annotRetryKey, setAnnotRetryKey] = useState(0);
  const [annotSaveState, setAnnotSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const lastSavedAnnotRef = useRef<Map<number, string>>(new Map());
  const pageRef = useRef(initialPage);
  useEffect(() => {
    pageRef.current = state.page;
  }, [state.page]);

  // Fila de salvamento POR PÁGINA (conserto da corrida, validação da
  // rodada 2): agendar a página B nunca cancela nem sobrescreve o
  // salvamento pendente da página A, a descarga ao navegar/sair
  // despacha TODAS as pendências, e a trava anti-apagar vive na fila
  // — nada sai antes de o carregamento voltar; quando ele volta,
  // todas as páginas marcadas antes dele são salvas, não só a atual.
  const annotQueueRef = useRef<AnnotationSaveQueue | null>(null);
  if (annotQueueRef.current == null) {
    annotQueueRef.current = new AnnotationSaveQueue(
      async (page, shapes) => {
        await api.savePageAnnotations({
          session_id: sessionId,
          document_id: documentId,
          page,
          shapes,
        });
      },
      {
        onSaving: () => setAnnotSaveState("saving"),
        onSaved: (page, shapes) => {
          lastSavedAnnotRef.current.set(page, JSON.stringify(shapes));
          setAnnotSaveState(
            annotQueueRef.current?.isIdle() ? "saved" : "saving",
          );
        },
        onError: () => setAnnotSaveState("error"),
        // Desenhou e desfez/limpou dentro do debounce: a pendência
        // foi cancelada e a tela já coincide com o servidor — sai do
        // "Guardando…" em vez de ficar nele para sempre.
        onCancel: () =>
          setAnnotSaveState(
            annotQueueRef.current?.isIdle() ? "saved" : "saving",
          ),
      },
    );
  }
  const annotQueue = annotQueueRef.current;
  // Fila da cópia offline da folha (correções pontuais): pendências
  // por página, descarga ao navegar/sair — o debounce solto anterior
  // era CANCELADO pelo cleanup ao sair/trocar de página em menos de
  // 900 ms, deixando cópia antiga ou ausente.
  const offlineQueueRef = useRef<OfflineFolhaSaveQueue | null>(null);
  if (offlineQueueRef.current == null) {
    offlineQueueRef.current = new OfflineFolhaSaveQueue(saveOfflineFolha);
  }
  const offlineQueue = offlineQueueRef.current;
  // Ao sair do visualizador, as pendências saem na hora (sem esperar
  // o debounce) — fechar a folha não perde a última marcação de
  // nenhuma página, nem a cópia offline dela. beforeunload/pagehide
  // cobrem fechar a aba/janela direto e o celular recolhendo o app.
  useEffect(() => {
    const flush = () => {
      void annotQueue.flush();
      void offlineQueue.flush();
    };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.getPageAnnotations({
          session_id: sessionId,
          document_id: documentId,
        });
        if (cancelled) return;
        for (const entry of res.pages) {
          const clean = sanitizeAnnotShapes(entry.shapes);
          if (!clean) continue;
          lastSavedAnnotRef.current.set(entry.page, JSON.stringify(clean));
          if (!annotQueue.isDirtyBeforeLoad(entry.page)) {
            shapesByPageRef.current.set(entry.page, clean);
          }
        }
        annotLoadedRef.current = true;
        setAnnotLoadFailed(false);
        const cur = pageRef.current;
        if (!annotQueue.isDirtyBeforeLoad(cur)) {
          applyShapes([...(shapesByPageRef.current.get(cur) ?? [])]);
        }
        // Marcou antes de carregar (em qualquer página): o trabalho
        // local vence e TODAS as páginas sujas são salvas agora —
        // não só a que está na tela (conserto da corrida).
        annotQueue.finishLoad();
        let count = 0;
        for (const list of shapesByPageRef.current.values()) {
          if (list.length > 0) count += 1;
        }
        setAnnotatedPages(count);
      } catch {
        // Falha de carregamento: a trava continua fechada — nada é
        // salvo por cima do estado desconhecido do servidor; as
        // páginas sujas ficam registradas para a nova tentativa.
        annotQueue.failLoad();
        if (!cancelled) setAnnotLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, documentId, annotRetryKey]);

  // Limpar tudo (com confirmação na tela): apaga as marcações
  // guardadas de TODAS as páginas deste desenho, no servidor e aqui.
  const clearAllAnnotations = async () => {
    if (clearingAll) return;
    cancelTextEdit();
    setClearingAll(true);
    try {
      // Nenhum salvamento pendente pode ressuscitar marcação depois
      // do apagar: cancela a fila e espera o que já foi despachado
      // pousar antes de limpar no servidor.
      annotQueue.cancelAll();
      await annotQueue.whenIdle();
      await api.clearPageAnnotations({
        session_id: sessionId,
        document_id: documentId,
      });
      shapesByPageRef.current.clear();
      undoByPageRef.current.clear();
      undoStackRef.current = [];
      setUndoCount(0);
      lastSavedAnnotRef.current.clear();
      lastSavedAnnotRef.current.set(pageRef.current, "[]");
      setSelected(null);
      applyShapes([]);
      setAnnotatedPages(0);
      setConfirmClearAll(false);
      setAnnotSaveState("saved");
    } catch {
      // O apagar falhou: as marcações continuam aqui e as pendências
      // canceladas voltam para a fila — nada se perde por tentar.
      for (const [p, list] of shapesByPageRef.current) {
        if (list.length > 0) annotQueue.schedule(p, list);
      }
      setAnnotSaveState("error");
    } finally {
      setClearingAll(false);
    }
  };
  // Collapsible toolbar (operator request 2026-12-09 — "agrupar essas
  // funções… sobraria mais espaço pra mostrar a folha maior"): the
  // header keeps only a COMPACT bar (page indicator, Anterior/Próxima,
  // zoom −/%/+ and Ajustar à tela) plus this toggle; the annotation
  // tools, colours, Desfazer, Limpar, Salvar como foto, Como usar and
  // the Voltar/Fechar button live in the expandable panel below it.
  // The panel starts COLLAPSED on every open (this state is per-mount
  // and the viewer remounts on each open), so the folha gets the
  // maximum area from the first paint.
  const [toolsOpen, setToolsOpen] = useState(false);
  const toggleTools = () => {
    setToolsOpen((v) => !v);
    setShowHelp(false);
    setShowTuning(false);
    // The header grows/shrinks with the panel: return to the fit
    // state so the ResizeObserver-driven fit recomputes against the
    // new viewport instead of leaving the sheet at a stale zoom.
    resetPz();
  };
  const dragStartRef = useRef<AnnotShape[] | null>(null);
  const pushUndo = () => {
    undoStackRef.current = pushUndoSnapshot(
      undoStackRef.current,
      shapesRef.current,
    );
    setUndoCount(undoStackRef.current.length);
  };
  const pushDragUndo = () => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (start && start !== shapesRef.current) {
      undoStackRef.current = pushUndoSnapshot(undoStackRef.current, start);
      setUndoCount(undoStackRef.current.length);
    }
  };
  const undoLast = () => {
    // A note still being typed is finalized first (its commit pushes
    // its own snapshot), so Ctrl+Z right after typing undoes that
    // note — the same contract as the Desfazer button.
    commitTextEdit();
    const stack = undoStackRef.current;
    const prev = stack[stack.length - 1];
    if (!prev) return;
    undoStackRef.current = stack.slice(0, -1);
    setUndoCount(undoStackRef.current.length);
    // The restored list may not hold the selected shape at the same
    // index — drop the selection rather than point at another shape.
    setSelected(null);
    applyShapes(prev);
  };

  // Text-note editor (the "Texto" tool and double-click editing). The
  // ref holds the live editor so commit/cancel stay correct no matter
  // which handler (Enter, blur, a toolbar click, Salvar como foto)
  // finalizes it; every finalizer is idempotent via the session id.
  const [textEdit, setTextEdit] = useState<TextEditState | null>(null);
  const textEditRef = useRef<TextEditState | null>(null);
  const textSessionRef = useRef(0);

  // Commits the open editor (if any): a new note joins the shapes, an
  // edited note takes the new words — or is removed when emptied.
  // Returns the resulting shapes list, or null when no editor was
  // open (or the session guard rejected a stale finalizer).
  const commitTextEdit = (session?: number): AnnotShape[] | null => {
    const cur = textEditRef.current;
    if (!cur) return null;
    if (session != null && cur.session !== session) return null;
    textEditRef.current = null;
    setTextEdit(null);
    const value = cur.value.trim();
    let next = shapesRef.current;
    if (cur.editIndex != null) {
      const idx = cur.editIndex;
      const existing = next[idx];
      // Re-committing the same words changes nothing — no undo step.
      if (existing && value && value === (existing.text ?? "")) {
        return next;
      }
      next = value
        ? next.map((s, i) => (i === idx ? { ...s, text: value } : s))
        : next.filter((_, i) => i !== idx);
    } else if (value) {
      next = [
        ...next,
        {
          kind: "text" as const,
          x1: cur.x,
          y1: cur.y,
          x2: cur.x,
          y2: cur.y,
          color: cur.color,
          text: value,
        },
      ];
    }
    if (next !== shapesRef.current) {
      pushUndo();
      applyShapes(next);
    }
    return next;
  };
  const cancelTextEdit = (session?: number) => {
    const cur = textEditRef.current;
    if (!cur) return;
    if (session != null && cur.session !== session) return;
    textEditRef.current = null;
    setTextEdit(null);
  };
  // Opens the editor at an image point: for a new note (editIndex
  // null, empty words, the currently chosen colour) or over an
  // existing note (its words prefilled, its own colour kept).
  const openTextEdit = (
    ix: number,
    iy: number,
    editIndex: number | null,
    initial: string,
  ) => {
    commitTextEdit();
    const img = imgRef.current;
    const view = viewRef.current;
    if (!img || !view || !img.naturalWidth) return;
    const ir = img.getBoundingClientRect();
    const vr = view.getBoundingClientRect();
    const scale = ir.width / img.naturalWidth;
    const existing =
      editIndex != null ? shapesRef.current[editIndex] : undefined;
    const st: TextEditState = {
      session: ++textSessionRef.current,
      x: ix,
      y: iy,
      value: initial,
      color: existing?.color ?? annotColor,
      editIndex,
      left: ir.left - vr.left + ix * scale,
      top: ir.top - vr.top + iy * scale,
      fontSize: Math.max(
        11,
        annotTextFontSize(img.naturalWidth) * scale,
      ),
    };
    textEditRef.current = st;
    setTextEdit(st);
  };

  // Changing page (Anterior/Próxima) returns to the fit view and
  // RESTORES that page's markings (persistência por página): the
  // previous page's shapes/undo were saved into the maps by
  // goToPage before the page changed, so nothing is lost.
  useEffect(() => {
    resetPz();
    const savedShapes = shapesByPageRef.current.get(state.page) ?? [];
    const savedUndo = undoByPageRef.current.get(state.page) ?? [];
    const restored = [...savedShapes];
    setShapes(restored);
    shapesRef.current = restored;
    undoStackRef.current = [...savedUndo];
    setUndoCount(undoStackRef.current.length);
    // Recount pages that carry markings (for the toolbar badge).
    let count = 0;
    for (const [p, list] of shapesByPageRef.current) {
      if (p === state.page ? restored.length > 0 : list.length > 0) count += 1;
    }
    setAnnotatedPages(count);
    dragStartRef.current = null;
    setDraft(null);
    drawRef.current = null;
    textDragRef.current = null;
    shapeDragRef.current = null;
    resizeRef.current = null;
    setSelected(null);
    textEditRef.current = null;
    setTextEdit(null);
    setNatSize(null);
    setSaveNote(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.page]);

  // Keep the per-page maps in sync with the live shapes/undo of the
  // current page, so a navigation that bypasses goToPage still finds
  // the latest markings saved.
  useEffect(() => {
    shapesByPageRef.current.set(state.page, [...shapes]);
    undoByPageRef.current.set(state.page, [...undoStackRef.current]);
    let count = 0;
    for (const list of shapesByPageRef.current.values()) {
      if (list.length > 0) count += 1;
    }
    setAnnotatedPages(count);
    // Persistência (rodada 2, item 5): o estado final das marcações
    // da página vai ao servidor (debounce curto; desfazer também
    // salva, porque o que fica guardado é o estado final). O guarda
    // único (syncAnnotationPageState) também cancela a pendência
    // quando o estado volta ao último salvo dentro do debounce —
    // desenhar e desfazer/limpar em menos de 500 ms não pode guardar
    // a marcação apagada, que ressuscitaria ao reabrir a folha.
    syncAnnotationPageState(
      annotQueue,
      state.page,
      shapes,
      lastSavedAnnotRef.current.get(state.page),
      annotLoadedRef.current,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapes, undoCount]);

  // Fit-to-screen layout (ajuste fino 2026-12-09 — "para a folha
  // aparecer inteira"): the folha's layout size is the largest size
  // that fits the viewport on BOTH axes, and the fit pan/zoom centres
  // it in the leftover space, so the whole sheet is visible at once
  // without scrolling the page. The ResizeObserver keeps the viewport
  // size current (rotation, the Como usar panel opening, the shell's
  // bars); when the fit changes, a view still AT the fit state
  // follows it, and a zoomed/panned view is only re-clamped into the
  // new bounds.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || state.status !== "ready") return;
    const measure = () =>
      setViewSize((prev) => {
        const next = { w: view.clientWidth, h: view.clientHeight };
        return prev && prev.w === next.w && prev.h === next.h ? prev : next;
      });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(view);
    return () => ro.disconnect();
  }, [state.status, state.image]);

  const fitSize =
    natSize && viewSize
      ? (() => {
          const s = Math.min(viewSize.w / natSize.w, viewSize.h / natSize.h);
          return {
            w: Math.max(1, Math.floor(natSize.w * s)),
            h: Math.max(1, Math.floor(natSize.h * s)),
          };
        })()
      : null;

  useEffect(() => {
    if (!fitSize || !viewSize) return;
    const fit: PanZoom = {
      scale: 1,
      tx: (viewSize.w - fitSize.w) / 2,
      ty: (viewSize.h - fitSize.h) / 2,
    };
    const prevFit = fitRef.current;
    fitRef.current = fit;
    const cur = pzRef.current;
    const atFit =
      cur.scale === 1 &&
      Math.abs(cur.tx - prevFit.tx) < 1 &&
      Math.abs(cur.ty - prevFit.ty) < 1;
    if (atFit) {
      if (cur.tx !== fit.tx || cur.ty !== fit.ty) setPz(fit);
    } else {
      setPz(
        clampPanZoom(cur, viewSize.w, viewSize.h, fitSize.w, fitSize.h, {
          min: tuningRef.current.minZoom,
          max: tuningRef.current.maxZoom,
        }),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitSize?.w, fitSize?.h, viewSize?.w, viewSize?.h]);

  // Pointer position → image pixel coordinates. The image's bounding
  // rect already includes the pan/zoom transform, so this stays exact
  // at any zoom level.
  const toImageCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * img.naturalWidth,
      y: ((clientY - rect.top) / rect.height) * img.naturalHeight,
    };
  };

  async function savePhoto() {
    if (!image || savingPhoto) return;
    // A note still being typed belongs in the photo too.
    const list = commitTextEdit() ?? shapesRef.current;
    setSavingPhoto(true);
    setSaveNote(null);
    try {
      await exportAnnotatedPng(
        `data:image/jpeg;base64,${image}`,
        list,
        `folha-${page}-anotada.png`,
      );
      setSaveNote("Foto salva — verifique a pasta de downloads do navegador.");
    } catch {
      setSaveNote("Não foi possível gerar a foto desta folha.");
    } finally {
      setSavingPhoto(false);
    }
  }

  // Mouse-wheel zoom, centred on the cursor. A native non-passive
  // listener: React's onWheel cannot preventDefault, and the page must
  // not scroll while the wheel is over the folha.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || state.status !== "ready") return;
    const onWheel = (e: WheelEvent) => {
      const img = imgRef.current;
      if (!img) return;
      e.preventDefault();
      // While a note is being typed the view stays put — zooming
      // would leave the editor floating away from its note.
      if (textEditRef.current) return;
      const rect = view.getBoundingClientRect();
      setPz(
        zoomPanZoomAt(
          pzRef.current,
          e.clientX - rect.left,
          e.clientY - rect.top,
          wheelZoomFactor(
            e.deltaY,
            e.deltaMode,
            tuningRef.current.wheelSensitivity,
          ),
          view.clientWidth,
          view.clientHeight,
          img.offsetWidth,
          img.offsetHeight,
          tuningLimits(),
        ),
      );
    };
    view.addEventListener("wheel", onWheel, { passive: false });
    return () => view.removeEventListener("wheel", onWheel);
  }, [state.status, state.image]);

  // ESC disarms the active annotation tool and returns to Mover.
  // The note editor's own Enter/ESC already commit + disarm (see
  // its onKeyDown); this
  // window listener covers the moments AFTER the editor closed —
  // focus is back on the page body or a toolbar button — and also
  // finalizes a note if one is somehow still open. Key presses aimed
  // at another field (the diagnosis form behind an in-tab viewer, a
  // select) are not the viewer's business and pass untouched.
  // The same listener owns Ctrl+Z (operator request 2026-12-09):
  // it undoes the last annotation change, up to the 10 kept in the
  // undo stack. Inside a field the chord keeps its native meaning
  // (undoing typed words), so field targets pass untouched there
  // too; Ctrl+Shift+Z (redo) is not claimed.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const inField = Boolean(
        t &&
          (t.tagName === "INPUT" ||
            t.tagName === "TEXTAREA" ||
            t.tagName === "SELECT" ||
            t.isContentEditable),
      );
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        (e.key === "z" || e.key === "Z")
      ) {
        if (inField) return;
        e.preventDefault();
        undoLast();
        return;
      }
      // Zoom por teclado (melhoria 5): +/− aproximam e afastam, 0
      // volta ao ajuste à tela — fora de campos, onde + e − são
      // texto. As setas deslocam a folha quando ELA está em foco.
      if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          zoomIn();
          return;
        }
        if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          zoomOut();
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          resetPzSmooth();
          return;
        }
        const view = viewRef.current;
        if (view && t === view && e.key.startsWith("Arrow")) {
          const img = imgRef.current;
          if (img) {
            e.preventDefault();
            const step = tuningRef.current.panStep;
            const dx =
              e.key === "ArrowLeft"
                ? step
                : e.key === "ArrowRight"
                  ? -step
                  : 0;
            const dy =
              e.key === "ArrowUp"
                ? step
                : e.key === "ArrowDown"
                  ? -step
                  : 0;
            setPz(
              clampPanZoom(
                {
                  scale: pzRef.current.scale,
                  tx: pzRef.current.tx + dx,
                  ty: pzRef.current.ty + dy,
                },
                view.clientWidth,
                view.clientHeight,
                img.offsetWidth,
                img.offsetHeight,
                tuningLimits(),
              ),
            );
            return;
          }
        }
      }
      if (e.key !== "Escape") return;
      if (inField) return;
      if (textEditRef.current) commitTextEdit();
      if (tool !== "move") setTool("move");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    const page = state.page;
    setState((prev) => ({ ...prev, status: "loading", image: null }));
    void (async () => {
      // PRIMARY source: the page image stored on the server. A tab
      // opened from the diagnosis link — by left click or by right
      // click → "abrir em nova aba" — must work on its own, so the
      // server is asked FIRST and the answer never depends on anything
      // the diagnosis tab left behind.
      //
      // preparing=true: the caderno was already read and its file is
      // on the server, but this page's image is not stored yet and the
      // backfill is filling the store in the background. Wait and ask
      // again (the backfill renders a few pages per stage, oldest
      // missing first) instead of showing a dead-end error — the
      // 2026-12-21 report was exactly this state surfacing as "falha
      // de comunicação" for a caderno that had already been read.
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          const res = await api.getDocumentPageImage({
            session_id: sessionId,
            document_id: documentId,
            page,
          });
          if (loadSeqRef.current !== seq) return;
          if (res.available && res.data_base64) {
            setState((prev) => ({
              ...prev,
              status: "ready",
              image: res.data_base64,
              docName: res.document_name,
              totalPages: res.page_count,
            }));
            return;
          }
          if (res.preparing) {
            setState((prev) => ({
              ...prev,
              status: "preparing",
              image: null,
              docName: res.document_name,
              totalPages: res.page_count,
            }));
            await new Promise((r) => setTimeout(r, 5000));
            if (loadSeqRef.current !== seq) return;
            continue;
          }
          // The server does not hold this page. Last resort: the stash
          // the diagnosis tab wrote at click time (only possible when
          // that tab had the drawing live in this same browser).
          const stashed = readStashedFolha(sessionId, documentId, page);
          if (stashed) {
            setState((prev) => ({
              ...prev,
              status: "ready",
              image: stashed,
              docName: res.document_name,
              totalPages: res.page_count,
            }));
            return;
          }
          setState((prev) => ({
            ...prev,
            status: "unavailable",
            image: null,
            docName: res.document_name,
            totalPages: res.page_count,
          }));
          return;
        } catch {
          if (loadSeqRef.current !== seq) return;
          const stashed = readStashedFolha(sessionId, documentId, page);
          if (stashed) {
            setState((prev) => ({
              ...prev,
              status: "ready",
              image: stashed,
            }));
            return;
          }
          setState((prev) => ({ ...prev, status: "error", image: null }));
          return;
        }
      }
      // The backfill did not reach this page in ~5 minutes: fall to
      // the error panel, whose retry button restarts the wait (and
      // re-kicks the backfill server-side).
      if (loadSeqRef.current === seq) {
        setState((prev) => ({ ...prev, status: "error", image: null }));
      }
    })();
  }, [sessionId, documentId, state.page, reloadKey]);

  // Cópia offline (rodada 3, item 9; descarga nas correções
  // pontuais): a folha efetivamente consultada fica guardada no
  // aparelho, com as marcações desenhadas, para leitura sem
  // resposta do servidor. Vai pela fila por página — desenhar não
  // dispara escrita a cada traço (debounce da fila), mas sair ou
  // trocar de página NÃO cancela mais o salvamento: a descarga em
  // flushAnnotSavesNow e no desmonte despacha a pendência na hora.
  // O produce lê as marcações mais recentes da página no despacho.
  useEffect(() => {
    if (state.status !== "ready" || !state.image) return;
    const image = state.image;
    const page = state.page;
    const docName = state.docName ?? `desenho ${documentId}`;
    const totalPages = state.totalPages;
    const scheduledShapes = shapes;
    offlineQueue.schedule(sessionId, documentId, page, async () => {
      const currentShapes =
        pageRef.current === page
          ? shapesRef.current
          : (shapesByPageRef.current.get(page) ?? scheduledShapes);
      const dataBase64 = await renderAnnotatedJpegBase64(
        image,
        currentShapes,
      );
      return {
        sessionId,
        documentId,
        docName,
        page,
        totalPages,
        dataBase64,
        shapes: currentShapes,
        savedAt: new Date().toISOString(),
      };
    });
    // Sem cleanup cancelando: a pendência é da fila, não do efeito.
  }, [
    state.status,
    state.image,
    state.page,
    state.docName,
    state.totalPages,
    shapes,
    sessionId,
    documentId,
  ]);

  // Descarga ao navegar/sair (conserto da corrida): finaliza a nota
  // em edição, agenda o estado final da página atual se ele ainda
  // não foi salvo e despacha TODAS as pendências na hora — igual à
  // aba avulsa. Sem isso, marcar A, trocar rápido para B e sair sem
  // voltar a A podia deixar a marcação de A só nesta tela.
  const flushAnnotSavesNow = () => {
    commitTextEdit();
    const cur = pageRef.current;
    const list = shapesRef.current;
    // Mesmo guarda único do efeito de persistência: se a página
    // voltou ao último estado salvo, a pendência intermediária é
    // cancelada ANTES da descarga — navegar/sair logo após desfazer
    // não despacha a marcação apagada.
    syncAnnotationPageState(
      annotQueue,
      cur,
      list,
      lastSavedAnnotRef.current.get(cur),
      annotLoadedRef.current,
    );
    void annotQueue.flush();
    // A cópia offline da página que está sendo deixada (e de
    // qualquer outra pendente) sai junto — navegar rápido não
    // deixa cópia velha para trás.
    void offlineQueue.flush();
  };

  function goToPage(page: number) {
    const total = state.totalPages;
    if (page < 1 || (total != null && page > total) || page === state.page) {
      return;
    }
    // Salva as marcações da página atual antes de sair dela — elas
    // voltam intactas quando o operador retornar a esta página — e
    // descarrega as pendências de todas as páginas no servidor.
    flushAnnotSavesNow();
    shapesByPageRef.current.set(state.page, [...shapesRef.current]);
    undoByPageRef.current.set(state.page, [...undoStackRef.current]);
    // In-tab mode (onClose set — the viewer was opened from a
    // diagnosis link inside the app tab): NO URL change at all, not
    // even a replaceState — in the Muse app shell any URL change on
    // the artifact document risks being intercepted as a file open
    // (the "blob_…" preview error the operator kept hitting on the
    // phone). Only a viewer tab opened directly at #/folha?… keeps
    // its hash in sync with the page.
    if (!onClose) {
      window.history.replaceState(
        null,
        "",
        folhaHash(sessionId, documentId, page),
      );
    }
    setState((prev) => ({ ...prev, page }));
  }

  const { page, status, image, docName, totalPages } = state;

  // "Off" conditions of the aria-disabled toolbar buttons (Design
  // 2): each carries its reason — shown in the status line under the
  // bar when tapped, and in the button's title while it is off.
  const prevOff = page <= 1;
  const nextOff = totalPages != null && page >= totalPages;
  const zoomOutOff = status !== "ready" || pz.scale <= tuning.minZoom + 0.001;
  const zoomInOff = status !== "ready" || pz.scale >= tuning.maxZoom - 0.001;
  const fitOff = status !== "ready" || panZoomAtFit(pz, fitRef.current);
  const undoOff = undoCount === 0 && !textEdit;
  const clearOff = shapes.length === 0 && !textEdit;
  const REASON_LOADING = "A folha ainda está carregando.";
  const REASON_PREV = "Você já está na primeira página do caderno.";
  const REASON_NEXT = "Você já está na última página do caderno.";
  const REASON_ZOOM_MIN = `Zoom mínimo: a folha já está em ${Math.round(tuning.minZoom * 100)}% do tamanho ajustado à tela.`;
  const REASON_ZOOM_MAX = `Zoom máximo: a folha já está em ${Math.round(tuning.maxZoom * 100)}% do tamanho ajustado à tela.`;
  const REASON_FIT = "A folha já está inteira na tela, ajustada.";
  const REASON_UNDO =
    "Nada para desfazer nesta página: nenhuma marcação foi alterada ainda.";
  const REASON_CLEAR = "Nada para limpar: esta página ainda não tem marcações.";

  return (
    <div className="anim-rise flex h-dvh flex-col overflow-hidden bg-[var(--bg)] pt-safe text-[var(--text)] sm:pt-0">
      <header className="z-20 order-2 flex flex-none flex-col border-t-2 border-t-[var(--accent)] bg-[var(--surface)]/90 pb-safe backdrop-blur sm:order-1 sm:border-b-2 sm:border-b-[var(--accent)] sm:border-t-0 sm:pb-0 sm:pt-safe">
        <div className="order-2 mx-auto flex w-full max-w-6xl items-center gap-3 px-3 py-2.5 sm:order-1 sm:px-4">
          <FileText
            className="h-5 w-5 shrink-0 text-[var(--accent)]"
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold text-white">
              {docName ?? "Folha do caderno"}
            </p>
            <p className="text-xs text-[var(--dim)]">
              Página {page}
              {totalPages != null ? ` de ${totalPages}` : ""} do caderno
            </p>
          </div>
          <button
            type="button"
            onClick={toggleTools}
            aria-expanded={toolsOpen}
            aria-controls="folha-ferramentas"
            aria-label={
              toolsOpen ? "Ocultar ferramentas" : "Mostrar ferramentas"
            }
            className={`flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 py-2 text-sm font-semibold ${
              toolsOpen
                ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            }`}
          >
            {toolsOpen ? (
              <ChevronDown className="h-4 w-4 sm:hidden" aria-hidden />
            ) : (
              <ChevronUp className="h-4 w-4 sm:hidden" aria-hidden />
            )}
            {toolsOpen ? (
              <ChevronUp className="hidden h-4 w-4 sm:block" aria-hidden />
            ) : (
              <ChevronDown className="hidden h-4 w-4 sm:block" aria-hidden />
            )}
            Ferramentas
          </button>
        </div>
        <div className="order-3 mx-auto flex w-full max-w-6xl flex-nowrap items-center justify-between gap-2 px-3 pb-3 sm:order-2 sm:flex-wrap sm:gap-3 sm:px-4">
          <button
            type="button"
            onClick={() => {
              if (prevOff) {
                showDisabledHint(REASON_PREV);
                return;
              }
              goToPage(page - 1);
            }}
            aria-disabled={prevOff}
            aria-label="Anterior"
            title={prevOff ? REASON_PREV : "Página anterior"}
            className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] sm:px-3 ${TOOLBAR_OFF_ARIA}`}
          >
            <ChevronLeft className="h-5 w-5" aria-hidden />
            <span className="hidden sm:inline">Anterior</span>
          </button>
          <div className="flex min-w-0 flex-nowrap items-center gap-1.5 sm:flex-wrap sm:gap-3">
            <span className="hidden font-mono text-xs text-[var(--dim)] sm:inline">
              Folha · pág. {page}
              {totalPages != null ? ` / ${totalPages}` : ""}
            </span>
            <span
              className="flex items-center gap-1"
              role="group"
              aria-label="Controles de zoom da folha"
            >
              <button
                type="button"
                onClick={() => {
                  if (zoomOutOff) {
                    showDisabledHint(
                      status !== "ready" ? REASON_LOADING : REASON_ZOOM_MIN,
                    );
                    return;
                  }
                  zoomOut();
                }}
                aria-disabled={zoomOutOff}
                aria-label="Diminuir zoom"
                title={
                  zoomOutOff
                    ? status !== "ready"
                      ? REASON_LOADING
                      : REASON_ZOOM_MIN
                    : "Diminuir zoom (−)"
                }
                className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF_ARIA}`}
              >
                <ZoomOut className="h-4 w-4" aria-hidden />
              </button>
              <span
                className="min-w-[2.5rem] text-center font-mono text-xs font-semibold text-[var(--accent)]"
                aria-label={`Zoom atual: ${Math.round(pz.scale * 100)} por cento`}
                role="status"
              >
                {Math.round(pz.scale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => {
                  if (zoomInOff) {
                    showDisabledHint(
                      status !== "ready" ? REASON_LOADING : REASON_ZOOM_MAX,
                    );
                    return;
                  }
                  zoomIn();
                }}
                aria-disabled={zoomInOff}
                aria-label="Aumentar zoom"
                title={
                  zoomInOff
                    ? status !== "ready"
                      ? REASON_LOADING
                      : REASON_ZOOM_MAX
                    : "Aumentar zoom (+)"
                }
                className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF_ARIA}`}
              >
                <ZoomIn className="h-4 w-4" aria-hidden />
              </button>
            </span>
            <button
              type="button"
              onClick={() => {
                if (fitOff) {
                  showDisabledHint(
                    status !== "ready" ? REASON_LOADING : REASON_FIT,
                  );
                  return;
                }
                resetPzSmooth();
              }}
              aria-disabled={fitOff}
              aria-label="Ajustar à tela"
              title={
                fitOff
                  ? status !== "ready"
                    ? REASON_LOADING
                    : REASON_FIT
                  : "Ajustar à tela: mostra a folha inteira"
              }
              className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF_ARIA}`}
            >
              <Maximize className="h-4 w-4" aria-hidden />
              <span className="hidden sm:inline">Ajustar à tela</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              if (nextOff) {
                showDisabledHint(REASON_NEXT);
                return;
              }
              goToPage(page + 1);
            }}
            aria-disabled={nextOff}
            aria-label="Próxima"
            title={nextOff ? REASON_NEXT : "Próxima página"}
            className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] sm:px-3 ${TOOLBAR_OFF_ARIA}`}
          >
            <span className="hidden sm:inline">Próxima</span>
            <ChevronRight className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {disabledHint ? (
          <div className="order-1 mx-auto w-full max-w-6xl px-3 pb-3 pt-3 sm:order-3 sm:pt-0" role="status">
            <p className="flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{disabledHint}</span>
            </p>
          </div>
        ) : null}
        {toolsOpen ? (
          <div id="folha-ferramentas" className="anim-pop order-1 max-h-[42dvh] overflow-y-auto pt-3 sm:order-4 sm:max-h-none sm:overflow-visible sm:pt-0">
            <div className="mx-auto flex max-w-6xl px-3 pb-3 sm:px-4">
              <button
                type="button"
                onClick={() => {
                  // Sair da folha descarrega as pendências antes.
                  flushAnnotSavesNow();
                  if (onClose) {
                    onClose();
                  } else {
                    window.close();
                  }
                }}
                className="flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-sm font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <X className="h-4 w-4" aria-hidden />
                {onClose ? "Voltar ao diagnóstico" : "Fechar"}
              </button>
            </div>
            <div
              className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-3 pb-3 sm:px-4"
              role="toolbar"
              aria-label="Ferramentas de anotação da folha"
            >
          {(
            [
              { key: "move", label: "Mover", Icon: Hand },
              { key: "ellipse", label: "Círculo", Icon: Circle },
              { key: "rect", label: "Retângulo", Icon: Square },
              { key: "arrow", label: "Seta", Icon: ArrowUpRight },
              { key: "text", label: "Texto", Icon: Type },
            ] as { key: AnnotTool; label: string; Icon: typeof Hand }[]
          ).map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              aria-pressed={tool === key}
              aria-label={`Ferramenta ${label}`}
              title={TOOL_TITLES[key]}
              onClick={() => {
                commitTextEdit();
                setTool(key);
              }}
              disabled={status !== "ready"}
              className={`flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 py-1.5 text-xs font-semibold ${TOOLBAR_OFF} ${
                tool === key
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden />
              {label}
            </button>
          ))}
          <span className="mx-1 flex items-center gap-1.5" role="group" aria-label="Cor da marcação">
            {/* Visible label of the colour group (Design 3): the
                swatches alone did not say what they were for. */}
            <span
              className="text-xs font-semibold text-[var(--dim)]"
              aria-hidden
            >
              Cor:
            </span>
            {ANNOT_COLORS.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={annotColor === c.value}
                aria-label={`Cor ${c.label}`}
                title={`Cor da marcação: ${c.label}`}
                onClick={() => setAnnotColor(c.value)}
                disabled={status !== "ready"}
                className={`flex h-11 w-11 shrink-0 items-center justify-center ${TOOLBAR_OFF}`}
              >
                <span
                  className="block h-6 w-6 rounded-full border-2"
                  style={{
                    backgroundColor: c.value,
                    borderColor:
                      annotColor === c.value ? "#ffffff" : "var(--border)",
                    boxShadow:
                      annotColor === c.value
                        ? "0 0 0 2px var(--accent)"
                        : undefined,
                  }}
                />
              </button>
            ))}
          </span>
          <span className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (undoOff) {
                  showDisabledHint(REASON_UNDO);
                  return;
                }
                undoLast();
              }}
              aria-disabled={undoOff}
              title={undoOff ? REASON_UNDO : "Desfazer a última alteração (Ctrl+Z)"}
              className={`flex min-h-[44px] items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF_ARIA}`}
            >
              <Undo2 className="h-3.5 w-3.5" aria-hidden />
              Desfazer
            </button>
            <button
              type="button"
              onClick={() => {
                if (clearOff) {
                  showDisabledHint(REASON_CLEAR);
                  return;
                }
                cancelTextEdit();
                if (shapesRef.current.length > 0) pushUndo();
                setSelected(null);
                applyShapes([]);
              }}
              aria-disabled={clearOff}
              title={
                clearOff
                  ? REASON_CLEAR
                  : "Limpar: apaga todas as marcações desta página (Ctrl+Z desfaz)"
              }
              className={`flex min-h-[44px] items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF_ARIA}`}
            >
              <Eraser className="h-3.5 w-3.5" aria-hidden />
              Limpar página
            </button>
            <button
              type="button"
              onClick={() => {
                if (annotatedPages === 0) {
                  showDisabledHint(
                    "Nada para limpar: nenhuma página deste desenho tem marcações guardadas.",
                  );
                  return;
                }
                if (annotLoadFailed) {
                  showDisabledHint(
                    "As marcações guardadas não puderam ser carregadas — tente carregar de novo antes de limpar tudo.",
                  );
                  return;
                }
                setConfirmClearAll(true);
              }}
              aria-disabled={annotatedPages === 0 || annotLoadFailed}
              title={
                annotLoadFailed
                  ? "As marcações guardadas não puderam ser carregadas — tente carregar de novo antes de limpar tudo"
                  : annotatedPages === 0
                    ? "Nada para limpar: nenhuma página deste desenho tem marcações guardadas"
                    : "Limpar tudo: apaga as marcações guardadas de todas as páginas deste desenho (pede confirmação)"
              }
              className={`flex min-h-[44px] items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--fault)] hover:text-[var(--fault)] ${TOOLBAR_OFF_ARIA}`}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              Limpar tudo
            </button>
            <button
              type="button"
              onClick={() => void savePhoto()}
              disabled={status !== "ready" || savingPhoto}
              title="Salvar como foto: baixa um PNG desta folha com as marcações"
              className={`flex min-h-[44px] items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--accent)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--on-accent)] hover:bg-[var(--accent-bright)] ${TOOLBAR_OFF}`}
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              {savingPhoto ? "Salvando…" : "Salvar como foto"}
            </button>
            <button
              type="button"
              onClick={() => setShowHelp((v) => !v)}
              aria-expanded={showHelp}
              aria-controls="folha-como-usar"
              className={`flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 py-1.5 text-xs font-bold ${
                showHelp
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--accent)] bg-[var(--surface-alt)] text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              }`}
            >
              <HelpCircle className="h-4 w-4" aria-hidden />
              Como usar
            </button>
            <button
              type="button"
              onClick={() => setShowTuning((v) => !v)}
              aria-expanded={showTuning}
              aria-controls="folha-ajustes"
              title="Ajustes finos: calibrar o passo do zoom, a roda do mouse, o deslize do ajuste e os limites do zoom"
              className={`flex min-h-[44px] items-center gap-1.5 rounded-[var(--radius-sm)] border px-3 py-1.5 text-xs font-bold ${
                showTuning
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden />
              Ajustes
            </button>
          </span>
          {annotatedPages > 0 ? (
            <span
              className="rounded-[var(--radius-sm)] border border-[var(--accent-dim)] bg-[var(--accent-soft)] px-2 py-1 font-mono text-xs text-[var(--accent)]"
              role="status"
              aria-label={`Marcações guardadas em ${annotatedPages} ${annotatedPages === 1 ? "página" : "páginas"} deste desenho`}
            >
              ● {annotatedPages}{" "}
              {annotatedPages === 1 ? "página com marcações" : "páginas com marcações"}
            </span>
          ) : null}
          {annotSaveState === "saving" ? (
            <span className="font-mono text-xs text-[var(--dim)]" role="status">
              Guardando marcações…
            </span>
          ) : annotSaveState === "saved" ? (
            <span className="font-mono text-xs text-[var(--ok)]" role="status">
              Marcações guardadas no servidor
            </span>
          ) : annotSaveState === "error" ? (
            <span className="font-mono text-xs text-[var(--fault)]" role="status">
              Não foi possível guardar as marcações agora — elas continuam
              nesta tela; marque ou desfaça algo para tentar de novo.
            </span>
          ) : null}
          {annotLoadFailed ? (
            <span className="flex flex-wrap items-center gap-2 text-xs text-[var(--warn)]" role="status">
              As marcações guardadas não puderam ser carregadas; as desta
              tela não serão salvas por cima delas.
              <button
                type="button"
                onClick={() => {
                  setAnnotLoadFailed(false);
                  setAnnotRetryKey((k) => k + 1);
                }}
                className="flex min-h-[44px] items-center rounded-[var(--radius-sm)] border border-[var(--warn-dim)] px-3 py-1.5 text-xs font-semibold text-[var(--warn)] hover:border-[var(--warn)]"
              >
                Tentar carregar de novo
              </button>
            </span>
          ) : null}
          {confirmClearAll ? (
            <span className="flex w-full flex-wrap items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--warn-dim)] bg-[var(--warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]" role="alert">
              <span>
                Apagar as marcações guardadas de{" "}
                <strong>
                  {annotatedPages}{" "}
                  {annotatedPages === 1 ? "página" : "páginas"}
                </strong>{" "}
                deste desenho? O desenho, a leitura e os diagnósticos
                continuam. Não dá para desfazer.
              </span>
              <button
                type="button"
                onClick={() => void clearAllAnnotations()}
                disabled={clearingAll}
                className="flex min-h-[44px] items-center rounded-[var(--radius-sm)] border border-[var(--fault)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-bold text-[var(--fault)] hover:bg-[var(--fault)] hover:text-white disabled:opacity-60"
              >
                {clearingAll ? "Apagando…" : "Apagar todas as marcações"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClearAll(false)}
                className="flex min-h-[44px] items-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                Cancelar
              </button>
            </span>
          ) : null}
          {saveNote ? (
            <span className="font-mono text-xs text-[var(--accent)]" role="status">
              {saveNote}
            </span>
          ) : null}
        </div>
        {showHelp ? (
          <div
            id="folha-como-usar"
            className="anim-pop mx-auto max-w-6xl px-3 pb-3 sm:px-4"
            role="region"
            aria-label="Como usar o visualizador de folha"
          >
            <div className="rounded-[var(--radius)] border border-[var(--accent-dim)] bg-[var(--well)] px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-bold text-white">
                  Como usar a folha
                </p>
                <button
                  type="button"
                  onClick={() => setShowHelp(false)}
                  aria-label="Fechar ajuda Como usar"
                  className="flex h-11 w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
              <ul className="mt-2 space-y-2.5 text-sm leading-relaxed text-[var(--text)]">
                <li className="flex gap-2.5">
                  <Hand className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden />
                  <span>
                    <strong className="text-white">O arraste muda com a ferramenta —</strong>
                    <span className="mt-1 block">
                      <strong className="text-white">Mover:</strong> arrastar
                      numa área livre desloca a folha; sobre uma forma ou um
                      texto já colocado, o arraste move a marcação, não a
                      folha.
                    </span>
                    <span className="mt-1 block">
                      <strong className="text-white">Círculo, Retângulo ou Seta:</strong>{" "}
                      arrastar desenha uma forma nova; sobre uma forma já
                      desenhada, o arraste move essa forma. Sobre um texto,
                      NÃO arrasta o texto — começa um desenho novo por cima
                      dele; para mover um texto, use Mover ou Texto.
                    </span>
                    <span className="mt-1 block">
                      <strong className="text-white">Texto:</strong> tocar num
                      ponto livre abre a caixa para escrever; sobre um texto
                      já colocado, o arraste move o texto.
                    </span>
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <Shapes className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden />
                  <span>
                    <strong className="text-white">Desenhar e redimensionar —</strong>{" "}
                    escolha Círculo, Retângulo ou Seta e arraste sobre a folha
                    para marcar uma área. Ao tocar numa forma ela fica
                    selecionada, com quadradinhos nas pontas: arraste um
                    quadradinho para redimensionar — nos cantos do círculo
                    e do retângulo; nas extremidades da seta, para alongar ou
                    mudar a direção dela. As alças respondem com Mover ou
                    com a ferramenta da própria forma ativa.
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <Type className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden />
                  <span>
                    <strong className="text-white">Texto —</strong>{" "}
                    toque ou clique na folha e escreva a observação. Enter
                    confirma, encerra a ferramenta e volta para Mover; ESC
                    faz o mesmo (com qualquer ferramenta, ESC volta para
                    Mover). Duplo clique sobre um
                    texto edita o conteúdo. Dentro da caixa, Ctrl+Z desfaz
                    palavras; fora, desfaz marcações.
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <Undo2 className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden />
                  <span>
                    <strong className="text-white">Ctrl+Z —</strong>{" "}
                    desfaz a última alteração, até 10 por página (forma,
                    texto, arrasto, redimensionamento ou Limpar). O botão Desfazer faz o mesmo.
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <ZoomIn className="mt-0.5 h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden />
                  <span>
                    <strong className="text-white">Zoom —</strong>{" "}
                    a folha abre inteira, ajustada à área da tela; botões
                    − e + na barra, teclas + e − (0 volta ao ajuste), roda
                    do mouse sobre a folha ou pinça com dois dedos no
                    celular ampliam a partir daí. A folha é alcançável por
                    Tab: com ela em foco, as setas movem a folha ampliada.
                    Duplo clique em Mover volta ao ajuste à tela — e o
                    Ajustar à tela desliza suavemente de volta, sem salto.
                    Um botão apagado nesta barra não está quebrado: toque
                    nele e ele explica o motivo (Anterior na primeira
                    página, Desfazer sem nada para desfazer…). O botão
                    Ajustes, aqui na barra, calibra o passo do zoom, a
                    sensibilidade da roda, o deslize do ajuste e os
                    limites mínimo e máximo.
                  </span>
                </li>
              </ul>
              <p className="mt-3 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
                As marcações ficam guardadas no servidor, por página
                deste desenho: feche a folha, volte outro dia — elas
                continuam aqui, cada página com as suas. Limpar página
                apaga só a página atual (Ctrl+Z desfaz); Limpar tudo
                apaga as de todas as páginas, com confirmação. Salvar
                como foto continua valendo para guardar uma cópia fora
                do app.
              </p>
            </div>
          </div>
        ) : null}
        {showTuning ? (
          <div
            id="folha-ajustes"
            className="anim-pop mx-auto max-w-6xl px-3 pb-3 sm:px-4"
            role="region"
            aria-label="Ajustes finos do visualizador de folha"
          >
            <div className="rounded-[var(--radius)] border border-[var(--accent-dim)] bg-[var(--well)] px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-bold text-white">
                  Ajustes finos do zoom e do deslocamento
                </p>
                <button
                  type="button"
                  onClick={() => setShowTuning(false)}
                  aria-label="Fechar ajustes finos"
                  className="flex h-11 w-11 shrink-0 items-center justify-center text-[var(--dim)] hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                Calibre o comportamento da folha ao seu gosto — cada
                mudança vale na hora e fica salva neste navegador, nos
                dois visualizadores. Os padrões são o comportamento de
                sempre.
              </p>
              <div className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                {(
                  [
                    {
                      key: "zoomStep",
                      label: "Passo do zoom (botões e teclas +/−)",
                      format: (v: number) => `×${v.toFixed(2)} por toque`,
                    },
                    {
                      key: "wheelSensitivity",
                      label: "Sensibilidade da roda do mouse",
                      format: (v: number) =>
                        `${Math.round((v / VIEWER_TUNING_DEFAULTS.wheelSensitivity) * 100)}% do padrão`,
                    },
                    {
                      key: "fitDurationMs",
                      label: "Deslize do “Ajustar à tela”",
                      format: (v: number) =>
                        v === 0 ? "desligado (salto direto)" : `${Math.round(v)} ms`,
                    },
                    {
                      key: "panStep",
                      label: "Passo das setas (folha ampliada)",
                      format: (v: number) => `${Math.round(v)} px por toque`,
                    },
                    {
                      key: "minZoom",
                      label: "Zoom mínimo",
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                    {
                      key: "maxZoom",
                      label: "Zoom máximo",
                      format: (v: number) => `${Math.round(v * 100)}%`,
                    },
                  ] as {
                    key: keyof ViewerTuning;
                    label: string;
                    format: (v: number) => string;
                  }[]
                ).map(({ key, label, format }) => {
                  const range = VIEWER_TUNING_RANGES[key];
                  return (
                    <label key={key} className="block">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--text)]">
                          {label}
                        </span>
                        <span className="font-mono text-xs text-[var(--accent)]">
                          {format(tuning[key])}
                        </span>
                      </span>
                      <input
                        type="range"
                        aria-label={label}
                        min={range.min}
                        max={range.max}
                        step={range.step}
                        value={tuning[key]}
                        onChange={(e) => {
                          const value = Number(e.target.value);
                          if (!Number.isFinite(value)) return;
                          const next = { ...tuningRef.current, [key]: value };
                          // Os limites nunca se cruzam: quem empurra um
                          // empurra o outro junto.
                          if (key === "minZoom" && next.minZoom >= next.maxZoom) {
                            next.maxZoom = next.minZoom + 0.5;
                          }
                          if (key === "maxZoom" && next.maxZoom <= next.minZoom) {
                            next.minZoom = next.maxZoom - 0.5;
                          }
                          setTuning(next);
                        }}
                        className="mt-1 w-full accent-[var(--accent)]"
                      />
                    </label>
                  );
                })}
              </div>
              <div className="mt-3 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setTuning({ ...VIEWER_TUNING_DEFAULTS })}
                  disabled={tuningIsDefault(tuning)}
                  className={`flex min-h-[44px] items-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold text-[var(--text)] hover:border-[var(--accent)] hover:text-[var(--accent)] ${TOOLBAR_OFF}`}
                >
                  Restaurar padrões
                </button>
                {tuningIsDefault(tuning) ? (
                  <span className="font-mono text-xs text-[var(--dim)]">
                    Valores padrão ativos.
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
          </div>
        ) : null}
      </header>

      <main className="order-1 mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-3 py-3 sm:order-2 sm:px-4">
        {status === "loading" ? (
          <p className="flex items-center gap-2 px-1 py-10 font-mono text-sm text-[var(--dim)]">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Carregando a folha…
          </p>
        ) : status === "preparing" ? (
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 py-8">
            <Loader2
              className="h-8 w-8 animate-spin text-[var(--accent)]"
              aria-hidden
            />
            <h1 className="mt-3 text-lg font-bold text-white">
              Preparando esta folha…
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--dim)]">
              Este caderno já foi lido e a leitura está salva — o que
              está sendo gerado agora, em segundo plano no servidor, é a
              imagem de cada página para o visualizador. A página {page}{" "}
              abre sozinha aqui assim que ficar pronta; não é preciso
              recarregar nem anexar o desenho de novo.
            </p>
          </div>
        ) : status === "ready" && image ? (
          <>
          <div
            ref={viewRef}
            tabIndex={0}
            role="region"
            aria-label="Folha do caderno. Use Tab para chegar aqui, as teclas mais e menos para o zoom, zero para ajustar à tela e as setas para mover a folha ampliada."
            className="relative min-h-0 flex-1 touch-none overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border)] bg-white select-none focus:border-[var(--accent)]"
            style={{
              cursor: dragging
                ? "grabbing"
                : tool === "text"
                  ? "text"
                  : tool !== "move"
                    ? "crosshair"
                    : "grab",
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              // A press on the folha takes over from any running
              // fit glide (Design 5).
              cancelPzTween();
              // Track every pointer for the pinch gesture; a second
              // finger down starts it — pan/draw pause and the
              // gesture owns the view until both fingers lift.
              if (!pinchRef.current) {
                pinchRef.current = {
                  pointers: new Map(),
                  startDist: 0,
                  startPz: pzRef.current,
                  pinched: false,
                };
              }
              const pinch = pinchRef.current;
              pinch.pointers.set(e.pointerId, {
                x: e.clientX,
                y: e.clientY,
              });
              if (pinch.pointers.size >= 2) {
                if (pinch.pointers.size === 2) {
                  pinch.pinched = true;
                  const [a, b] = [...pinch.pointers.values()];
                  if (a && b) {
                    pinch.startDist = Math.hypot(b.x - a.x, b.y - a.y);
                    pinch.startPz = pzRef.current;
                  }
                  // A note being typed would float away from its
                  // place under a pinch — commit it first.
                  commitTextEdit();
                  dragRef.current = null;
                  drawRef.current = null;
                  textDragRef.current = null;
                  shapeDragRef.current = null;
                  setDraft(null);
                  setDragging(false);
                }
                e.currentTarget.setPointerCapture(e.pointerId);
                return;
              }
              // Resize grab: pressing a HANDLE of the selected shape
              // RESIZES it instead of moving/drawing/panning —
              // checked before every tool branch, so the handles are
              // grabbable with Mover or the shape's own tool active.
              // The tolerance is ~26 screen px in image coordinates
              // at the current zoom: a finger finds the handle even
              // though the drawn square is smaller.
              {
                const selShape =
                  selected != null
                    ? shapesRef.current[selected]
                    : undefined;
                const imgEl = imgRef.current;
                if (
                  selShape &&
                  selShape.kind !== "text" &&
                  imgEl?.naturalWidth
                ) {
                  const p = toImageCoords(e.clientX, e.clientY);
                  const rect = imgEl.getBoundingClientRect();
                  const handle = p
                    ? shapeHandleAt(
                        selShape,
                        p.x,
                        p.y,
                        rect.width
                          ? (26 * imgEl.naturalWidth) / rect.width
                          : 0,
                      )
                    : null;
                  if (handle && selected != null) {
                    commitTextEdit();
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    dragStartRef.current = shapesRef.current;
                    resizeRef.current = {
                      pointerId: e.pointerId,
                      index: selected,
                      handle,
                      orig: selShape,
                    };
                    setDragging(true);
                    return;
                  }
                }
              }
              if (tool === "text") {
                // Text tool. preventDefault is LOAD-BEARING here
                // (desktop bug, operator report 2026-12-09: "o botão
                // Texto está sem função" on the PC): openTextEdit
                // mounts the input and autoFocus focuses it during
                // this pointerdown, but the mousedown that follows
                // would run its default focus step — the folha image
                // is not focusable, so focus falls back to the page
                // body, the input blurs in the same instant and its
                // blur handler commits the still-empty note, closing
                // the editor before a single letter can be typed.
                // Cancelling the pointerdown suppresses that focus
                // step, so the editor keeps focus and the note can
                // be typed. (The standalone tab wiring has always
                // preventDefaulted its pointerdown, which is why
                // Texto worked there.)
                e.preventDefault();
                // Pressing an EXISTING note DRAGS it along the folha
                // — the same grab as the Mover tool. Until v38 this
                // press stacked a NEW empty editor on top of the
                // note instead, so right after placing notes (when
                // Texto is still the active tool — the natural
                // moment to adjust a note's position) grabbing a
                // note visibly did nothing: the operator's "nao
                // arrasta" report. The press first finalizes any
                // note still being typed, so the hit test sees the
                // final list; a press anywhere else opens the note
                // editor at that point, as before. Editing a note's
                // words stays on the double click.
                commitTextEdit();
                const p = toImageCoords(e.clientX, e.clientY);
                const imgEl = imgRef.current;
                if (p && imgEl?.naturalWidth) {
                  const idx = textShapeIndexAt(
                    shapesRef.current,
                    p.x,
                    p.y,
                    imgEl.naturalWidth,
                  );
                  const s =
                    idx >= 0 ? shapesRef.current[idx] : undefined;
                  if (s) {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    dragStartRef.current = shapesRef.current;
                    setSelected(null);
                    textDragRef.current = {
                      pointerId: e.pointerId,
                      index: idx,
                      grabDx: p.x - s.x1,
                      grabDy: p.y - s.y1,
                    };
                    setDragging(true);
                    return;
                  }
                }
                if (p) openTextEdit(p.x, p.y, null, "");
                return;
              }
              e.currentTarget.setPointerCapture(e.pointerId);
              if (tool !== "move") {
                // Shape tool active. Pressing an EXISTING drawn
                // shape DRAGS it along the folha — the same grab
                // the text notes got in v38, so right after drawing
                // a shape (when its tool is still active — the
                // natural moment to adjust its position) the
                // operator can nudge it instead of redrawing. A
                // press anywhere else DRAWS a new shape on the
                // folha (image coordinates), it does not pan.
                const p = toImageCoords(e.clientX, e.clientY);
                if (!p) return;
                const imgEl = imgRef.current;
                if (imgEl?.naturalWidth) {
                  const idx = shapeIndexAt(
                    shapesRef.current,
                    p.x,
                    p.y,
                    imgEl.naturalWidth,
                  );
                  const s =
                    idx >= 0 ? shapesRef.current[idx] : undefined;
                  if (s) {
                    dragStartRef.current = shapesRef.current;
                    setSelected(idx);
                    shapeDragRef.current = {
                      pointerId: e.pointerId,
                      index: idx,
                      startX: p.x,
                      startY: p.y,
                      orig: s,
                    };
                    setDragging(true);
                    return;
                  }
                }
                setSelected(null);
                drawRef.current = { pointerId: e.pointerId };
                setDraft({
                  kind: tool,
                  x1: p.x,
                  y1: p.y,
                  x2: p.x,
                  y2: p.y,
                  color: annotColor,
                });
                return;
              }
              if (tool === "move") {
                // Mover tool pressing ON a placed text note drags
                // the NOTE along the folha instead of panning: the
                // press finalizes any note still being typed first
                // (so the hit test sees the final list), then the
                // topmost note under the pointer is grabbed by the
                // offset between the pointer and its top-left.
                commitTextEdit();
                const p = toImageCoords(e.clientX, e.clientY);
                const imgEl = imgRef.current;
                if (p && imgEl?.naturalWidth) {
                  const idx = textShapeIndexAt(
                    shapesRef.current,
                    p.x,
                    p.y,
                    imgEl.naturalWidth,
                  );
                  const s =
                    idx >= 0 ? shapesRef.current[idx] : undefined;
                  if (s) {
                    dragStartRef.current = shapesRef.current;
                    setSelected(null);
                    textDragRef.current = {
                      pointerId: e.pointerId,
                      index: idx,
                      grabDx: p.x - s.x1,
                      grabDy: p.y - s.y1,
                    };
                    setDragging(true);
                    return;
                  }
                  // No note under the pointer: a placed DRAWN shape
                  // under it is dragged along the folha instead of
                  // panning, exactly like the note above.
                  const sIdx = shapeIndexAt(
                    shapesRef.current,
                    p.x,
                    p.y,
                    imgEl.naturalWidth,
                  );
                  const sh =
                    sIdx >= 0 ? shapesRef.current[sIdx] : undefined;
                  if (sh) {
                    dragStartRef.current = shapesRef.current;
                    setSelected(sIdx);
                    shapeDragRef.current = {
                      pointerId: e.pointerId,
                      index: sIdx,
                      startX: p.x,
                      startY: p.y,
                      orig: sh,
                    };
                    setDragging(true);
                    return;
                  }
                }
              }
              setSelected(null);
              dragRef.current = {
                pointerId: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                tx: pzRef.current.tx,
                ty: pzRef.current.ty,
              };
              setDragging(true);
            }}
            onPointerMove={(e) => {
              const pinch = pinchRef.current;
              if (pinch && pinch.pointers.has(e.pointerId)) {
                pinch.pointers.set(e.pointerId, {
                  x: e.clientX,
                  y: e.clientY,
                });
                if (pinch.pointers.size >= 2) {
                  const [a, b] = [...pinch.pointers.values()];
                  const view = viewRef.current;
                  const img = imgRef.current;
                  if (a && b && view && img && pinch.startDist > 0) {
                    const dist = Math.hypot(b.x - a.x, b.y - a.y);
                    const rect = view.getBoundingClientRect();
                    setPz(
                      zoomPanZoomAt(
                        pinch.startPz,
                        (a.x + b.x) / 2 - rect.left,
                        (a.y + b.y) / 2 - rect.top,
                        dist / pinch.startDist,
                        view.clientWidth,
                        view.clientHeight,
                        img.offsetWidth,
                        img.offsetHeight,
                        tuningLimits(),
                      ),
                    );
                  }
                  return;
                }
              }
              // A finger left down when a pinch ended must not start
              // a drag until it lifts.
              if (pinchIgnoreRef.current === e.pointerId) return;
              const resize = resizeRef.current;
              if (resize && resize.pointerId === e.pointerId) {
                // Resizing the selected shape: the dragged handle
                // follows the pointer; the new geometry is computed
                // from the ORIGINAL shape on every move (via
                // resizedShape, clamped to the folha and to a
                // minimum size) and written into the shapes list.
                const p = toImageCoords(e.clientX, e.clientY);
                const img = imgRef.current;
                if (p && img?.naturalWidth && img.naturalHeight) {
                  const cur = shapesRef.current[resize.index];
                  if (cur && cur.kind !== "text") {
                    const next = resizedShape(
                      resize.orig,
                      resize.handle,
                      p.x,
                      p.y,
                      img.naturalWidth,
                      img.naturalHeight,
                    );
                    if (
                      next.x1 !== cur.x1 ||
                      next.y1 !== cur.y1 ||
                      next.x2 !== cur.x2 ||
                      next.y2 !== cur.y2
                    ) {
                      applyShapes(
                        shapesRef.current.map((s, i) =>
                          i === resize.index ? next : s,
                        ),
                      );
                    }
                  }
                }
                return;
              }
              const textDrag = textDragRef.current;
              if (textDrag && textDrag.pointerId === e.pointerId) {
                // Dragging a placed text note: its top-left follows
                // the pointer (minus the grab offset), clamped so
                // the whole box stays on the folha.
                const p = toImageCoords(e.clientX, e.clientY);
                const img = imgRef.current;
                if (p && img?.naturalWidth && img.naturalHeight) {
                  const cur = shapesRef.current[textDrag.index];
                  if (cur && cur.kind === "text") {
                    const pos = clampTextTopLeft(
                      cur.text ?? "",
                      p.x - textDrag.grabDx,
                      p.y - textDrag.grabDy,
                      img.naturalWidth,
                      img.naturalHeight,
                    );
                    if (pos.x !== cur.x1 || pos.y !== cur.y1) {
                      applyShapes(
                        shapesRef.current.map((s, i) =>
                          i === textDrag.index
                            ? { ...s, x1: pos.x, y1: pos.y, x2: pos.x, y2: pos.y }
                            : s,
                        ),
                      );
                    }
                  }
                }
                return;
              }
              const shapeDrag = shapeDragRef.current;
              if (shapeDrag && shapeDrag.pointerId === e.pointerId) {
                // Dragging a placed drawn shape: its corners follow
                // the pointer's displacement from the grab point,
                // clamped so the whole shape stays on the folha.
                const p = toImageCoords(e.clientX, e.clientY);
                const img = imgRef.current;
                if (p && img?.naturalWidth && img.naturalHeight) {
                  const cur = shapesRef.current[shapeDrag.index];
                  if (cur && cur.kind !== "text") {
                    const d = clampShapeDelta(
                      shapeDrag.orig,
                      p.x - shapeDrag.startX,
                      p.y - shapeDrag.startY,
                      img.naturalWidth,
                      img.naturalHeight,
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
                      applyShapes(
                        shapesRef.current.map((s, i) =>
                          i === shapeDrag.index
                            ? { ...s, x1: nx1, y1: ny1, x2: nx2, y2: ny2 }
                            : s,
                        ),
                      );
                    }
                  }
                }
                return;
              }
              if (drawRef.current?.pointerId === e.pointerId) {
                const p = toImageCoords(e.clientX, e.clientY);
                if (p) {
                  setDraft((prev) =>
                    prev ? { ...prev, x2: p.x, y2: p.y } : prev,
                  );
                }
                return;
              }
              const drag = dragRef.current;
              const view = viewRef.current;
              const img = imgRef.current;
              if (!drag || !view || !img || e.pointerId !== drag.pointerId) {
                return;
              }
              setPz(
                clampPanZoom(
                  {
                    scale: pzRef.current.scale,
                    tx: drag.tx + (e.clientX - drag.startX),
                    ty: drag.ty + (e.clientY - drag.startY),
                  },
                  view.clientWidth,
                  view.clientHeight,
                  img.offsetWidth,
                  img.offsetHeight,
                  tuningLimits(),
                ),
              );
            }}
            onPointerUp={(e) => {
              if (releasePinchPointer(e)) return;
              if (pinchIgnoreRef.current === e.pointerId) {
                pinchIgnoreRef.current = null;
                return;
              }
              if (resizeRef.current?.pointerId === e.pointerId) {
                // The shape already sits at its resized geometry —
                // every move wrote it into the shapes list. The
                // whole resize is ONE undo step, and the shape stays
                // selected so its handles remain for another adjust.
                resizeRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (textDragRef.current?.pointerId === e.pointerId) {
                // The note already sits at its dropped position —
                // every move wrote it into the shapes list. The
                // whole drag is ONE undo step.
                textDragRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (shapeDragRef.current?.pointerId === e.pointerId) {
                // The shape already sits at its dropped position —
                // every move wrote it into the shapes list. The
                // whole drag is ONE undo step.
                shapeDragRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (drawRef.current?.pointerId === e.pointerId) {
                drawRef.current = null;
                if (
                  draft &&
                  shapeIsMeaningful(
                    draft,
                    imgRef.current?.naturalWidth || 1350,
                  )
                ) {
                  pushUndo();
                  const nextList = [...shapesRef.current, draft];
                  applyShapes(nextList);
                  // A freshly drawn shape stays selected, handles
                  // showing, so its size can be adjusted right away.
                  setSelected(nextList.length - 1);
                }
                setDraft(null);
                return;
              }
              if (dragRef.current?.pointerId === e.pointerId) {
                dragRef.current = null;
                setDragging(false);
              }
            }}
            onPointerCancel={(e) => {
              if (releasePinchPointer(e)) return;
              if (pinchIgnoreRef.current === e.pointerId) {
                pinchIgnoreRef.current = null;
                return;
              }
              if (resizeRef.current?.pointerId === e.pointerId) {
                // A cancelled resize still changed the shape (every
                // move wrote it) — it stays one undo step.
                resizeRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (textDragRef.current?.pointerId === e.pointerId) {
                // A cancelled drag still moved the note (every move
                // wrote it) — it stays one undo step.
                textDragRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (shapeDragRef.current?.pointerId === e.pointerId) {
                shapeDragRef.current = null;
                pushDragUndo();
                setDragging(false);
                return;
              }
              if (drawRef.current?.pointerId === e.pointerId) {
                drawRef.current = null;
                setDraft(null);
                return;
              }
              if (dragRef.current?.pointerId === e.pointerId) {
                dragRef.current = null;
                setDragging(false);
              }
            }}
            onDoubleClick={(e) => {
              // Double click on a placed note reopens it for editing;
              // anywhere else, in Mover mode, it returns to the fit
              // view as before.
              if (tool === "move" || tool === "text") {
                const p = toImageCoords(e.clientX, e.clientY);
                if (p) {
                  const idx = textShapeIndexAt(
                    shapesRef.current,
                    p.x,
                    p.y,
                    imgRef.current?.naturalWidth || 1350,
                  );
                  const s =
                    idx >= 0 ? shapesRef.current[idx] : undefined;
                  if (s) {
                    openTextEdit(s.x1, s.y1, idx, s.text ?? "");
                    return;
                  }
                }
              }
              if (tool === "move") resetPzSmooth();
            }}
          >
            <div
              className="relative"
              style={{
                width: fitSize ? fitSize.w : undefined,
                height: fitSize ? fitSize.h : undefined,
                transform: `translate(${pz.tx}px, ${pz.ty}px) scale(${pz.scale})`,
                transformOrigin: "0 0",
              }}
            >
              <img
                key={page}
                ref={imgRef}
                src={`data:image/jpeg;base64,${image}`}
                alt={`Página ${page} de ${docName ?? "caderno"}`}
                draggable={false}
                className="anim-fade block h-full w-full"
                onLoad={() => {
                  const img = imgRef.current;
                  if (img && img.naturalWidth) {
                    setNatSize({
                      w: img.naturalWidth,
                      h: img.naturalHeight,
                    });
                  }
                }}
              />
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox={
                  natSize ? `0 0 ${natSize.w} ${natSize.h}` : undefined
                }
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {natSize
                  ? [...shapes, ...(draft ? [draft] : [])].map((s, i) => (
                      <ShapeSvg
                        key={i}
                        shape={s}
                        naturalWidth={natSize.w}
                      />
                    ))
                  : null}
                {natSize &&
                selected != null &&
                shapes[selected] &&
                shapes[selected].kind !== "text"
                  ? (() => {
                      const selShape = shapes[selected];
                      if (!selShape) return null;
                      // Handles sized for the screen: ~16px at the
                      // current zoom, whatever the folha's scale.
                      const dispW = fitSize
                        ? fitSize.w * pz.scale
                        : natSize.w;
                      const handleSize =
                        dispW > 0
                          ? Math.min(
                              natSize.w * 0.09,
                              Math.max(
                                annotStrokeWidth(natSize.w) * 3,
                                (16 * natSize.w) / dispW,
                              ),
                            )
                          : annotStrokeWidth(natSize.w) * 5;
                      return (
                        <SelectionSvg
                          shape={selShape}
                          naturalWidth={natSize.w}
                          handleSize={handleSize}
                        />
                      );
                    })()
                  : null}
              </svg>
            </div>
            {textEdit ? (
              <input
                key={textEdit.session}
                type="text"
                aria-label="Texto da anotação"
                placeholder="Escreva a observação…"
                maxLength={ANNOT_TEXT_MAX}
                value={textEdit.value}
                enterKeyHint="done"
                autoFocus
                onFocus={(e) => e.target.select()}
                onChange={(e) => {
                  const next = { ...textEdit, value: e.target.value };
                  textEditRef.current = next;
                  setTextEdit(next);
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === "Escape") {
                    // Enter and ESC are both "terminei de digitar"
                    // keys: they CONFIRM the note — the words stay
                    // on the folha — and disarm the Texto tool,
                    // returning to Mover, so the next tap/click on
                    // the folha pans/selects instead of stacking
                    // another text box. ESC got this behaviour on
                    // 2026-12-09; Enter joined it on 2026-12-11
                    // after the operator typed a note on the phone,
                    // pressed Enter on the mobile keyboard and the
                    // Texto tool stayed active ("ela continua
                    // ativa"). Blurring explicitly also closes the
                    // mobile keyboard instead of leaving it up over
                    // the folha with nothing left to type into.
                    e.preventDefault();
                    commitTextEdit(textEdit.session);
                    e.currentTarget.blur();
                    setTool("move");
                  }
                }}
                onBlur={() => commitTextEdit(textEdit.session)}
                className="absolute z-10 select-text border px-1.5 py-0.5 font-bold outline-none"
                style={{
                  left: textEdit.left,
                  top: textEdit.top,
                  fontSize: textEdit.fontSize,
                  lineHeight: 1.25,
                  color: textEdit.color,
                  borderColor: textEdit.color,
                  background: "rgba(10, 15, 20, 0.88)",
                  minWidth: 150,
                }}
              />
            ) : null}
          </div>
          </>
        ) : status === "error" ? (
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 py-8">
            <AlertTriangle
              className="h-8 w-8 text-[var(--warn)]"
              aria-hidden
            />
            <h1 className="mt-3 text-lg font-bold text-white">
              Não foi possível carregar esta folha
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--dim)]">
              Houve uma falha de comunicação ao buscar a imagem da página{" "}
              {page}. A leitura do caderno e o arquivo dele continuam
              salvos no servidor — toque em tentar de novo e a folha é
              buscada (e preparada, se ainda faltar) sem reler o desenho.
            </p>
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              className="mt-4 min-h-[44px] rounded-[var(--radius-sm)] border border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-2 text-sm font-bold text-[var(--accent-bright)] hover:bg-[var(--surface-alt)]"
            >
              Tentar de novo
            </button>
          </div>
        ) : (
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 py-8">
            <AlertTriangle
              className="h-8 w-8 text-[var(--warn)]"
              aria-hidden
            />
            <h1 className="mt-3 text-lg font-bold text-white">
              Folha não disponível nesta aba
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--dim)]">
              A imagem da página {page}
              {docName ? ` de “${docName}”` : ""} não está guardada nem
              nesta aba nem no servidor. Os cadernos lidos agora têm a
              imagem de cada página guardada no servidor durante a
              leitura, então os links das páginas funcionam sempre; este
              caderno, porém, foi lido antes disso e nem a imagem das
              páginas nem o arquivo dele ficaram guardados.
            </p>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--dim)]">
              Para ver esta folha, volte à aba do HydroDiag AI, abra a
              sessão com o caderno anexado e toque novamente no link da
              página no diagnóstico — a folha abre aqui, nesta aba, em
              tamanho legível. Se isso não for possível, anexe o arquivo
              do caderno novamente: o arquivo fica guardado no servidor,
              as imagens das páginas são geradas em segundo plano (sem
              reler o caderno) e os links passam a funcionar sempre.
            </p>
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              className="mt-4 min-h-[44px] rounded-[var(--radius-sm)] border border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-2 text-sm font-bold text-[var(--accent-bright)] hover:bg-[var(--surface-alt)]"
            >
              Tentar de novo
            </button>
          </div>
        )}
      </main>
    </div>
  );
}
