// Which note a drawing panel shows under its health badge.
//
// The dead-button defect (validação da rodada 1): a duplicate-by-
// content document (e.g. document 18, identical to the complete 17)
// showed its duplicate badge/note AND, right below, the old
// "A leitura em segundo plano falhou… Tentar a leitura de novo" note
// with a retry button the server always refuses — a dead button
// contradicting the badge. It happened whenever the guided-removal
// branch did not render (no live session id in that panel), because
// the failure note was the fall-through.
//
// Rule, pinned here so both panels and the regression suite share it:
// a non-blocking duplicate NEVER gets the reading-failure/retry note.
// A genuinely failed document (e.g. session 16, partial reading)
// keeps its failure note and retry exactly as before.

export type DocHealthFlags = {
  health_kind: string;
  non_blocking: boolean;
  removable: boolean;
};

export function isNonBlockingDuplicate(
  health: DocHealthFlags | null | undefined,
): boolean {
  if (!health) return false;
  return (
    health.non_blocking ||
    health.removable ||
    health.health_kind === "duplicate"
  );
}

// True when the panel may render ReadingBackgroundNote (background
// reading progress / failure + retry) for this document.
export function shouldShowReadingBackgroundNote(
  health: DocHealthFlags | null | undefined,
): boolean {
  return !isNonBlockingDuplicate(health);
}
