// Offline reading copy (rodada 3, item 9).
//
// What the platform allows, proven in this build (see DATA-PLAN):
// the app document is served by the Muse shell (blob:/sandboxed
// iframe on the operator's phone), so the artifact cannot register
// its own service worker or manifest — it cannot guarantee the APP
// ITSELF loads with zero connection. What it CAN do reliably is
// keep, on the device, a copy of the last diagnosis the operator
// opened plus the folha images he actually consulted, in IndexedDB
// (localStorage fallback), and show that copy — sealed with the
// date/time it was saved — whenever the app is open but the server
// does not answer. New diagnoses, caderno reading and chat still
// require connection; the copy is reading-only and never presented
// as current data.
//
// Pure merge/validation logic lives here for the regression suite;
// the storage adapter is a thin IndexedDB/localStorage wrapper that
// never throws into the UI.

import type { AnnotShape } from "./annotations";
import { sanitizeAnnotShapes } from "./annotations";

export interface OfflineDiagnosisCopy {
  sessionId: number;
  sessionTitle: string;
  question: string;
  focusLabel: string | null;
  markdown: string;
  diagnosisCreatedAt: string;
  documents: { id: number; name: string; pageCount: number }[];
  /** ISO timestamp when this copy was saved on the device. */
  savedAt: string;
}

export interface OfflineFolhaCopy {
  sessionId: number;
  documentId: number;
  docName: string;
  page: number;
  totalPages: number | null;
  /** JPEG base64 of the folha as consulted. */
  dataBase64: string;
  shapes: AnnotShape[];
  savedAt: string;
}

export interface OfflineCopy {
  version: 1;
  diagnosis: OfflineDiagnosisCopy | null;
  folhas: OfflineFolhaCopy[];
  updatedAt: string;
}

export const OFFLINE_MAX_FOLHAS = 12;
const OFFLINE_KEY = "hydrodiag:offline-copy:v1";
const DB_NAME = "hydrodiag-offline";
const STORE = "copies";

export function emptyOfflineCopy(nowIso: string): OfflineCopy {
  return { version: 1, diagnosis: null, folhas: [], updatedAt: nowIso };
}

export function mergeOfflineDiagnosis(
  copy: OfflineCopy | null,
  diagnosis: OfflineDiagnosisCopy,
): OfflineCopy {
  const base = copy ?? emptyOfflineCopy(diagnosis.savedAt);
  // Folhas of a DIFFERENT session do not belong to this diagnosis'
  // copy — keeping them would mix cadernos. Same-session folhas stay.
  const folhas = base.folhas.filter((f) => f.sessionId === diagnosis.sessionId);
  return {
    version: 1,
    diagnosis,
    folhas,
    updatedAt: diagnosis.savedAt,
  };
}

export function mergeOfflineFolha(
  copy: OfflineCopy | null,
  folha: OfflineFolhaCopy,
  maxFolhas = OFFLINE_MAX_FOLHAS,
): OfflineCopy {
  const base = copy ?? emptyOfflineCopy(folha.savedAt);
  // Correções pontuais (validação da rodada 3): a cópia guarda UM
  // diagnóstico e as folhas DELE. Folha de outra sessão — rota
  // direta #/folha de uma sessão antiga, por exemplo — NÃO entra
  // nesta cópia: o painel daria a entender que ela pertence ao
  // último diagnóstico guardado. Sem diagnóstico guardado, a
  // primeira folha define a sessão da cópia e folhas de outra
  // sessão também não se misturam. Para guardar a folha de outra
  // sessão, o operador abre o diagnóstico dela (mergeOfflineDiagnosis
  // troca a cópia inteira, folhas incluídas).
  const ownerSessionId =
    base.diagnosis?.sessionId ?? base.folhas[0]?.sessionId ?? null;
  if (ownerSessionId != null && folha.sessionId !== ownerSessionId) {
    return base;
  }
  const rest = base.folhas.filter(
    (f) =>
      !(
        f.sessionId === folha.sessionId &&
        f.documentId === folha.documentId &&
        f.page === folha.page
      ),
  );
  // Most recently consulted last; the cap drops the OLDEST folhas.
  const folhas = [...rest, folha].slice(-Math.max(1, maxFolhas));
  return { ...base, folhas, updatedAt: folha.savedAt };
}

// Datas guardadas são validadas de verdade (correções pontuais):
// savedAt inválido como string qualquer passava na validação e a
// formatação (Intl.DateTimeFormat) lançava RangeError, quebrando a
// tela. Em uso normal o app grava ISO válido; isto é robustez
// contra armazenamento corrompido — data inválida degrada com
// graça (diagnóstico inválido, folha descartada), nunca exceção.
export function isValidOfflineDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  const t = Date.parse(value);
  return Number.isFinite(t);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v != null;
}

function validBase64(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= 3_000_000 &&
    /^[A-Za-z0-9+/=]+$/.test(v)
  );
}

// A stored copy is only shown when it validates whole: a corrupt or
// foreign value degrades to "no offline copy", never to a broken or
// misleading screen.
export function validateOfflineCopy(value: unknown): OfflineCopy | null {
  if (!isRecord(value) || value.version !== 1) return null;
  let diagnosis: OfflineDiagnosisCopy | null = null;
  if (value.diagnosis != null) {
    const d = value.diagnosis;
    if (!isRecord(d)) return null;
    if (
      typeof d.sessionId !== "number" ||
      typeof d.sessionTitle !== "string" ||
      typeof d.question !== "string" ||
      typeof d.markdown !== "string" ||
      d.markdown.length === 0 ||
      d.markdown.length > 200_000 ||
      !isValidOfflineDate(d.diagnosisCreatedAt) ||
      !isValidOfflineDate(d.savedAt) ||
      !Array.isArray(d.documents)
    ) {
      return null;
    }
    const documents = d.documents.flatMap((doc) => {
      if (!isRecord(doc)) return [];
      if (
        typeof doc.id !== "number" ||
        typeof doc.name !== "string" ||
        typeof doc.pageCount !== "number"
      ) {
        return [];
      }
      return [{ id: doc.id, name: doc.name, pageCount: doc.pageCount }];
    });
    diagnosis = {
      sessionId: d.sessionId,
      sessionTitle: d.sessionTitle,
      question: d.question,
      focusLabel: typeof d.focusLabel === "string" ? d.focusLabel : null,
      markdown: d.markdown,
      diagnosisCreatedAt: d.diagnosisCreatedAt,
      documents,
      savedAt: d.savedAt,
    };
  }
  if (!Array.isArray(value.folhas)) return null;
  const folhas: OfflineFolhaCopy[] = [];
  for (const f of value.folhas.slice(-OFFLINE_MAX_FOLHAS)) {
    if (!isRecord(f)) continue;
    if (
      typeof f.sessionId !== "number" ||
      typeof f.documentId !== "number" ||
      typeof f.docName !== "string" ||
      typeof f.page !== "number" ||
      !validBase64(f.dataBase64) ||
      !isValidOfflineDate(f.savedAt)
    ) {
      continue;
    }
    // Cópia já misturada no armazenamento (gravada antes da guarda
    // de sessão, ou corrompida): folha de sessão diferente da do
    // diagnóstico — ou, sem diagnóstico, da primeira folha válida —
    // é descartada na leitura, nunca exibida como se fosse dele.
    const ownerSessionId =
      diagnosis?.sessionId ?? folhas[0]?.sessionId ?? null;
    if (ownerSessionId != null && f.sessionId !== ownerSessionId) {
      continue;
    }
    folhas.push({
      sessionId: f.sessionId,
      documentId: f.documentId,
      docName: f.docName,
      page: f.page,
      totalPages: typeof f.totalPages === "number" ? f.totalPages : null,
      dataBase64: f.dataBase64,
      shapes: sanitizeAnnotShapes(f.shapes) ?? [],
      savedAt: f.savedAt,
    });
  }
  if (!diagnosis && folhas.length === 0) return null;
  return {
    version: 1,
    diagnosis,
    folhas,
    updatedAt: isValidOfflineDate(value.updatedAt)
      ? value.updatedAt
      : (diagnosis?.savedAt ?? folhas[folhas.length - 1]?.savedAt ?? ""),
  };
}

// --- fila de salvamento da folha offline (correções pontuais) -------------
//
// O salvamento da folha consultada era um debounce solto de 900 ms
// cujo cleanup CANCELAVA a escrita: abrir/marcar e sair ou trocar
// de página antes disso deixava cópia antiga ou ausente. Esta fila
// é o único caminho de salvamento dos DOIS visualizadores (interno
// e aba avulsa — a avulsa nem salvava): pendências são POR PÁGINA
// (agendar B nunca cancela A), o debounce só atrasa a escrita
// enquanto o operador desenha, e flush() — chamado ao navegar,
// fechar, sair ou esconder a aba — despacha TODAS as pendências na
// hora, sem janela de perda. O produce é chamado no despacho, não
// no agendamento, então o estado gravado é o mais recente da
// página (marcações incluídas), nunca um retrato velho.
export type OfflineFolhaProducer = () => Promise<OfflineFolhaCopy>;

export class OfflineFolhaSaveQueue {
  private pending = new Map<string, OfflineFolhaProducer>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private save: (folha: OfflineFolhaCopy) => Promise<unknown>,
    private delayMs = 900,
  ) {}

  private static keyOf(sessionId: number, documentId: number, page: number) {
    return `${sessionId}:${documentId}:${page}`;
  }

  schedule(
    sessionId: number,
    documentId: number,
    page: number,
    produce: OfflineFolhaProducer,
  ): void {
    this.pending.set(
      OfflineFolhaSaveQueue.keyOf(sessionId, documentId, page),
      produce,
    );
    if (this.timer != null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  hasPending(sessionId?: number, documentId?: number, page?: number): boolean {
    if (sessionId == null || documentId == null || page == null) {
      return this.pending.size > 0;
    }
    return this.pending.has(
      OfflineFolhaSaveQueue.keyOf(sessionId, documentId, page),
    );
  }

  // Despacha todas as pendências agora. Nunca lança: a cópia
  // offline é rede de segurança, falha nela não quebra a folha.
  // Chamadas concorrentes compartilham o mesmo despacho; pendência
  // agendada DURANTE um despacho sai no flush seguinte (ou no
  // timer), nunca se perde.
  flush(): Promise<void> {
    if (this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      return this.inFlight.then(() => this.flush());
    }
    if (this.pending.size === 0) return Promise.resolve();
    const batch = [...this.pending.values()];
    this.pending.clear();
    this.inFlight = (async () => {
      for (const produce of batch) {
        try {
          await this.save(await produce());
        } catch {
          // Best-effort: armazenamento cheio/indisponível não
          // interrompe a consulta da folha.
        }
      }
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}

// --- storage adapter (IndexedDB first, localStorage fallback) ---------------

function idbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined" && indexedDB != null;
  } catch {
    return false;
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB indisponível"));
    req.onblocked = () => reject(new Error("IndexedDB bloqueado"));
  });
}

async function idbGet(): Promise<unknown> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(OFFLINE_KEY);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error ?? new Error("leitura offline falhou"));
    });
  } finally {
    db.close();
  }
}

async function idbPut(value: OfflineCopy | null): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      if (value == null) store.delete(OFFLINE_KEY);
      else store.put(value, OFFLINE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("escrita offline falhou"));
      tx.onabort = () => reject(tx.error ?? new Error("escrita offline abortada"));
    });
  } finally {
    db.close();
  }
}

function localGet(): unknown {
  try {
    const raw = localStorage.getItem(OFFLINE_KEY);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function localPut(value: OfflineCopy | null): boolean {
  try {
    if (value == null) localStorage.removeItem(OFFLINE_KEY);
    else localStorage.setItem(OFFLINE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export type OfflineStorageKind = "indexeddb" | "localstorage" | "none";

export async function loadOfflineCopy(): Promise<OfflineCopy | null> {
  if (idbAvailable()) {
    try {
      const fromIdb = validateOfflineCopy(await idbGet());
      if (fromIdb) return fromIdb;
    } catch {
      // Fall through to localStorage.
    }
  }
  return validateOfflineCopy(localGet());
}

export async function saveOfflineCopy(
  copy: OfflineCopy | null,
): Promise<OfflineStorageKind> {
  if (idbAvailable()) {
    try {
      await idbPut(copy);
      // Keep no second, older copy behind in localStorage.
      localPut(null);
      return "indexeddb";
    } catch {
      // Quota/blocked: try the smaller store below.
    }
  }
  return localPut(copy) ? "localstorage" : "none";
}

export async function saveOfflineDiagnosis(
  diagnosis: OfflineDiagnosisCopy,
): Promise<OfflineStorageKind> {
  const current = await loadOfflineCopy();
  return saveOfflineCopy(mergeOfflineDiagnosis(current, diagnosis));
}

export async function saveOfflineFolha(
  folha: OfflineFolhaCopy,
): Promise<OfflineStorageKind> {
  const current = await loadOfflineCopy();
  return saveOfflineCopy(mergeOfflineFolha(current, folha));
}

export async function clearOfflineCopy(): Promise<OfflineStorageKind> {
  const kind = await saveOfflineCopy(null);
  localPut(null);
  return kind;
}
