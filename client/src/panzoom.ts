// Pan & zoom math for the folha (drawing sheet) viewer, shared by the
// two viewer paths: the in-app route (FolhaViewer, React state) and the
// standalone blob: tab (plain DOM wired from the diagnosis tab in App).
//
// Model: the folha image is laid out at "fit" size — the largest
// size that fits its viewport on BOTH axes (largura E altura), so
// the whole sheet is on screen at once — and then transformed with
// `translate(tx, ty) scale(scale)` and `transform-origin: 0 0`.
// scale 1 is the fit-to-screen state; each viewer centres the sheet
// in the leftover viewport space, so the fit offsets are
// ((view − image) / 2) per axis rather than PAN_ZOOM_FIT's (0, 0) —
// PAN_ZOOM_FIT is only the fallback before the sizes are known. The
// displayed zoom percentage is scale × 100. The viewport clips the
// overflow (overflow: hidden), so panning just moves the offsets.
//
// Limits: 50%–400% of the fit size. Offsets are clamped so the image
// can never be dragged/zoomed completely out of the viewport: on each
// axis the offset stays within [min(0, view − image), max(0, view −
// image)] — when the scaled image is larger than the viewport that is
// [view − image, 0] (image always covers the viewport), and when it is
// smaller it is [0, view − image] (image stays inside the viewport).

export type PanZoom = { scale: number; tx: number; ty: number };

export const PAN_ZOOM_FIT: PanZoom = { scale: 1, tx: 0, ty: 0 };
export const PAN_ZOOM_MIN = 0.5;
export const PAN_ZOOM_MAX = 4;

// Zoom limits as an argument (Design 6): the defaults above are the
// historical behaviour; the viewer's Ajustes finos panel can narrow
// or widen them live (see viewerTuning.ts), and every clamp/zoom
// helper then honours the tuned pair instead of the constants.
export type PanZoomLimits = { min: number; max: number };
export const PAN_ZOOM_DEFAULT_LIMITS: PanZoomLimits = {
  min: PAN_ZOOM_MIN,
  max: PAN_ZOOM_MAX,
};

function clampAxis(offset: number, view: number, image: number): number {
  const span = view - image;
  const lo = Math.min(0, span);
  const hi = Math.max(0, span);
  return Math.min(hi, Math.max(lo, offset));
}

// Clamps scale to the limits (50%–400% by default) and the offsets
// so the image stays in reach of the viewport. imgW/imgH are the
// image's FIT (layout) size; the scaled size is imgW × scale.
export function clampPanZoom(
  pz: PanZoom,
  viewW: number,
  viewH: number,
  imgW: number,
  imgH: number,
  limits: PanZoomLimits = PAN_ZOOM_DEFAULT_LIMITS,
): PanZoom {
  const scale = Math.min(limits.max, Math.max(limits.min, pz.scale));
  return {
    scale,
    tx: clampAxis(pz.tx, viewW, imgW * scale),
    ty: clampAxis(pz.ty, viewH, imgH * scale),
  };
}

// Zooms by `factor`, keeping the image point under (cx, cy) — viewport
// coordinates, e.g. the mouse cursor — fixed on screen.
export function zoomPanZoomAt(
  pz: PanZoom,
  cx: number,
  cy: number,
  factor: number,
  viewW: number,
  viewH: number,
  imgW: number,
  imgH: number,
  limits: PanZoomLimits = PAN_ZOOM_DEFAULT_LIMITS,
): PanZoom {
  const scale = Math.min(limits.max, Math.max(limits.min, pz.scale * factor));
  const ratio = scale / pz.scale;
  return clampPanZoom(
    {
      scale,
      tx: cx - (cx - pz.tx) * ratio,
      ty: cy - (cy - pz.ty) * ratio,
    },
    viewW,
    viewH,
    imgW,
    imgH,
    limits,
  );
}

// Multiplicative zoom factor for one wheel event. deltaMode 1 is
// "lines" (classic mouse wheels report 3 lines per notch); pixel-mode
// deltas (trackpads, precision wheels) are used as-is. The
// sensitivity coefficient is tunable (Design 6 — Ajustes finos);
// 0.002 is the historical default.
export function wheelZoomFactor(
  deltaY: number,
  deltaMode: number,
  sensitivity = 0.002,
): number {
  const dy = deltaMode === 1 ? deltaY * 33 : deltaY;
  return Math.exp(-dy * sensitivity);
}

// Whether `pz` IS the fit state `fit` (scale 1 at the fit offsets,
// within half a pixel) — the condition that disables "Ajustar à
// tela" in both viewers.
export function panZoomAtFit(pz: PanZoom, fit: PanZoom): boolean {
  return (
    pz.scale === 1 &&
    Math.abs(pz.tx - fit.tx) < 0.5 &&
    Math.abs(pz.ty - fit.ty) < 0.5
  );
}

// Smooth pan/zoom tween (Design 5 da auditoria): "Ajustar à tela"
// glides back to the fit state over ~320 ms instead of jumping.
// Easing is the console's ease-out (cubic-bezier(0.22, 1, 0.36, 1) ≈
// power3.out), interpolated per component; the last frame lands
// EXACTLY on `to`. The frame source is injected (the in-app viewer
// passes its own window's rAF; the standalone wiring passes the
// folha tab opener's), and the caller owns reduced-motion: when the
// operator prefers reduced motion it must not start the tween at
// all — it sets the fit state directly. Returns a handle whose
// cancel() stops the tween mid-flight (any new gesture — wheel,
// drag, zoom button, page change — cancels, so the animation never
// fights the operator's hand).
export function animatePanZoom(args: {
  from: PanZoom;
  to: PanZoom;
  durationMs?: number;
  requestFrame: (cb: (t: number) => void) => number;
  cancelFrame: (id: number) => void;
  onFrame: (pz: PanZoom) => void;
}): { cancel: () => void } {
  const duration = args.durationMs ?? 320;
  let frameId: number | null = null;
  let start: number | null = null;
  let cancelled = false;
  const step = (t: number) => {
    if (cancelled) return;
    if (start == null) start = t;
    const raw = duration > 0 ? Math.min(1, (t - start) / duration) : 1;
    // ease-out cubic ≈ the console's --ease-out.
    const e = 1 - Math.pow(1 - raw, 3);
    const { from, to } = args;
    args.onFrame(
      raw >= 1
        ? to
        : {
            scale: from.scale + (to.scale - from.scale) * e,
            tx: from.tx + (to.tx - from.tx) * e,
            ty: from.ty + (to.ty - from.ty) * e,
          },
    );
    if (raw < 1 && !cancelled) {
      frameId = args.requestFrame(step);
    } else {
      frameId = null;
    }
  };
  frameId = args.requestFrame(step);
  return {
    cancel: () => {
      cancelled = true;
      if (frameId != null) args.cancelFrame(frameId);
      frameId = null;
    },
  };
}
