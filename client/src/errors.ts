// Operator-facing error wording for the analysis flow (extracted from
// App.tsx in rodada 1 so the regression suite can cover it directly).
//
// Rule: raw transport/runtime text NEVER reaches the screen. A timeout,
// a connection reset or an unconfirmed result is translated into clear
// Portuguese that says what happened, what is already saved, and the
// one action that resolves it. Authored PT-BR messages (this file's and
// the server actions') pass through.

export function isTimeoutError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return /timed out|timeout/i.test(raw);
}

// A failure of the SERVER-SIDE background reading, thrown while an
// analysis waits for that reading. The background job runs BY ITSELF,
// so its failure is a background event, not something the operator
// attempted: friendlyAnalyzeError presents the reading's own operator
// message untouched instead of wrapping it as a failed diagnosis.
export class BackgroundReadingError extends Error {}

// The platform's unconfirmed-result failure: the action may WELL have
// completed on the server — only the confirmation was lost in
// transport. The operator must check for the saved result before
// trying anything again.
export function isUnconfirmedResultError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return /could not confirm|confirm the result|reload to check/i.test(raw);
}

// Transport failures between the page and the service (connection
// resets, fetch failures, the inference channel dropping a call).
export function isTransportError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return /failed to fetch|fetch failed|network|econnreset|econnrefused|econnaborted|etimedout|epipe|eai_again|socket|connection|web artifact|inference failed/i.test(
    raw,
  );
}

// Authored PT-BR messages carry diacritics; runtime/platform texts
// (English, OS codes) do not. Only authored messages may be shown
// verbatim in the banner.
export function looksAuthoredPtBr(raw: string): boolean {
  return /[áàâãéêíóôõúç]/i.test(raw);
}

export function friendlyAnalyzeError(
  error: unknown,
  hasSavedProgress: boolean,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (error instanceof BackgroundReadingError) return raw;
  // Quality-gate refusal (rodada 1): already a complete operator
  // message naming what was missing — show it exactly as authored.
  if (raw.startsWith("O diagnóstico gerado não passou na trava de qualidade")) {
    return raw;
  }
  if (isUnconfirmedResultError(error)) {
    return hasSavedProgress
      ? "A comunicação com o servidor caiu na hora de confirmar o resultado — ele pode ter sido salvo mesmo assim. Confira o resultado abaixo (ou no Histórico) antes de tentar de novo: se o diagnóstico estiver lá, não precisa tocar em nada. As páginas já lidas estão guardadas."
      : "A comunicação com o servidor caiu na hora de confirmar o resultado — ele pode ter sido salvo mesmo assim. Confira o resultado abaixo (ou no Histórico) antes de tentar de novo: se o diagnóstico estiver lá, não precisa tocar em nada.";
  }
  if (isTimeoutError(error)) {
    return hasSavedProgress
      ? "Uma etapa demorou além do limite, mesmo após as tentativas automáticas. As páginas já lidas foram guardadas: toque em “Diagnosticar falha” para CONTINUAR de onde parou, sem reler o que já foi lido."
      : "A leitura demorou além do limite, mesmo após as tentativas automáticas. Toque em “Diagnosticar falha” para tentar de novo — as páginas são lidas em grupos pequenos justamente para evitar esse limite.";
  }
  if (isTransportError(error)) {
    return hasSavedProgress
      ? "A análise foi interrompida por uma falha de comunicação com o serviço de IA. As páginas já lidas foram guardadas: verifique sua conexão e confira se o diagnóstico não foi salvo mesmo assim (abaixo ou no Histórico) antes de continuar de onde parou."
      : "A análise foi interrompida por uma falha de comunicação com o serviço de IA. Verifique sua conexão e confira se o diagnóstico não foi salvo mesmo assim (abaixo ou no Histórico) antes de tentar de novo.";
  }
  if (looksAuthoredPtBr(raw)) {
    return `A análise falhou: ${raw} Toque em “Diagnosticar falha” para tentar novamente.`;
  }
  return hasSavedProgress
    ? "A análise falhou por um problema inesperado no serviço. As páginas já lidas foram guardadas: toque em “Diagnosticar falha” para continuar de onde parou, sem reler o que já foi lido."
    : "A análise falhou por um problema inesperado no serviço. Toque em “Diagnosticar falha” para tentar novamente.";
}

// --- Chat errors (rodada 3, item 8) ----------------------------------------
//
// Same rule as the diagnosis flow: raw transport/runtime text never
// reaches the chat. The old chat path showed `error.message` verbatim
// for anything that was not a timeout — an ECONNRESET or an English
// platform message landed on the operator's screen as-is. Authored
// PT-BR messages from the server (session without diagnosis,
// unsupported image format) still pass through, because they already
// say exactly what to do.
export function friendlyChatError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (isUnconfirmedResultError(error)) {
    return "A comunicação com o servidor caiu na hora de confirmar o envio — a mensagem pode ter sido salva mesmo assim. Confira a conversa acima antes de enviar de novo, para não duplicar.";
  }
  if (isTimeoutError(error)) {
    return "A resposta demorou além do limite. Sua mensagem e o anexo continuam aqui: toque em enviar para tentar de novo.";
  }
  if (isTransportError(error)) {
    return "A conversa foi interrompida por uma falha de comunicação com o serviço de IA. Verifique sua conexão e toque em enviar para tentar de novo — sua mensagem e o anexo não foram perdidos.";
  }
  if (looksAuthoredPtBr(raw)) {
    return raw;
  }
  return "Não foi possível enviar agora por um problema inesperado no serviço. Sua mensagem e o anexo continuam aqui: toque em enviar para tentar de novo.";
}

// Attachment processing errors in the chat: the specific, authored
// causes (password, invalid PDF, unsupported type) are kept; any
// technical detail describeFileError would append is replaced by a
// clear instruction — the chat is not the place for a stack detail.
export function friendlyChatAttachError(
  described: string,
  fileName: string,
): string {
  if (/protegido por senha|não é um PDF válido|não é suportado/i.test(described)) {
    return described;
  }
  return `Não foi possível ler “${fileName}” aqui no chat. Tente de novo, envie uma foto da folha ou anexe o desenho no Passo 1.`;
}
