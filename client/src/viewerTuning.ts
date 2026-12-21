// Ajustes finos do visualizador de folha (Design 6 da auditoria —
// painel de calibração ao vivo, estilo Tweakpane): os parâmetros que
// antes eram constantes no código — passo do zoom dos botões/teclas,
// sensibilidade da roda do mouse, duração do deslize do "Ajustar à
// tela", passo das setas e limites mínimo/máximo do zoom — viram
// valores ajustáveis na hora, nos DOIS visualizadores (rota interna
// FolhaViewer e aba avulsa escrita por folha.ts, ligada em App.tsx).
//
// Os valores valem para ESTE navegador: ficam em localStorage (a aba
// avulsa roda na mesma origem, então lê os mesmos ajustes) e os
// padrões são exatamente o comportamento de sempre — quem nunca abrir
// o painel não percebe diferença nenhuma. Nada vai ao servidor:
// nenhuma leitura, diagnóstico ou dado salvo depende disto.

export type ViewerTuning = {
  // Fator multiplicativo de cada toque em +/− (botões e teclas).
  zoomStep: number;
  // Coeficiente exponencial do zoom pela roda do mouse.
  wheelSensitivity: number;
  // Duração do deslize do "Ajustar à tela", em ms (0 = salto direto).
  fitDurationMs: number;
  // Passo das setas ao deslocar a folha ampliada, em px de tela.
  panStep: number;
  // Limites do zoom, como fração do ajuste à tela (1 = 100%).
  minZoom: number;
  maxZoom: number;
};

export const VIEWER_TUNING_DEFAULTS: ViewerTuning = {
  zoomStep: 1.25,
  wheelSensitivity: 0.002,
  fitDurationMs: 320,
  panStep: 48,
  minZoom: 0.5,
  maxZoom: 4,
};

// Faixas de cada controle do painel — os mesmos limites valem na
// leitura do localStorage, para um valor gravado à mão ou corrompido
// nunca produzir um zoom impossível.
export const VIEWER_TUNING_RANGES: Record<
  keyof ViewerTuning,
  { min: number; max: number; step: number }
> = {
  zoomStep: { min: 1.1, max: 1.6, step: 0.05 },
  wheelSensitivity: { min: 0.0005, max: 0.004, step: 0.00025 },
  fitDurationMs: { min: 0, max: 800, step: 20 },
  panStep: { min: 16, max: 128, step: 8 },
  minZoom: { min: 0.25, max: 1, step: 0.05 },
  maxZoom: { min: 2, max: 8, step: 0.5 },
};

const STORAGE_KEY = "hydrodiag:viewer-tuning:v1";

function clampField(key: keyof ViewerTuning, value: unknown): number {
  const fallback = VIEWER_TUNING_DEFAULTS[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const range = VIEWER_TUNING_RANGES[key];
  return Math.min(range.max, Math.max(range.min, value));
}

// Reads the saved tuning, field by field: a missing or invalid field
// falls back to its default, and minZoom always stays below maxZoom.
export function loadViewerTuning(): ViewerTuning {
  let raw: Partial<Record<keyof ViewerTuning, unknown>> = {};
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) raw = JSON.parse(stored) as typeof raw;
  } catch {
    raw = {};
  }
  const tuning: ViewerTuning = {
    zoomStep: clampField("zoomStep", raw.zoomStep),
    wheelSensitivity: clampField("wheelSensitivity", raw.wheelSensitivity),
    fitDurationMs: clampField("fitDurationMs", raw.fitDurationMs),
    panStep: clampField("panStep", raw.panStep),
    minZoom: clampField("minZoom", raw.minZoom),
    maxZoom: clampField("maxZoom", raw.maxZoom),
  };
  if (tuning.minZoom >= tuning.maxZoom) {
    tuning.minZoom = VIEWER_TUNING_DEFAULTS.minZoom;
    tuning.maxZoom = VIEWER_TUNING_DEFAULTS.maxZoom;
  }
  return tuning;
}

// Best-effort save: a full/blocked localStorage just means the tuning
// lasts for this viewing only — never an error on screen.
export function saveViewerTuning(tuning: ViewerTuning): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tuning));
  } catch {
    // Sem persistência neste navegador; os ajustes valem na sessão.
  }
}

export function tuningIsDefault(tuning: ViewerTuning): boolean {
  return (Object.keys(VIEWER_TUNING_DEFAULTS) as (keyof ViewerTuning)[]).every(
    (key) => tuning[key] === VIEWER_TUNING_DEFAULTS[key],
  );
}
