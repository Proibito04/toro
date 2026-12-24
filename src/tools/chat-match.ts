/** At least this much of a name is in the chat's own: see `scoreText`. Below it they only share some words. */
const WHOLE_NAME = 60;

/**
 * The one chat a name stands for, or null when Edoardo has to choose.
 * `sure` is for what cannot be taken back: there the only candidate is not enough when it merely shares a word.
 */
export function pickChat<T extends { score: number }>(candidates: T[], sure = false): T | null {
  const exact = candidates.filter((c) => c.score >= 95);
  if (exact.length === 1) return exact[0];
  const [only] = candidates;
  return candidates.length === 1 && (!sure || only.score >= WHOLE_NAME) ? only : null;
}
