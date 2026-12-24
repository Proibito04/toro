/**
 * Deterministic candidate selection helpers. Never guesses or picks the first item on a tie.
 */

export type SelectionResult<T> =
  | { kind: "selected"; item: T }
  | { kind: "not_found" }
  | { kind: "ambiguous"; candidates: readonly T[] };

/**
 * Selects the unique item matching `predicate`.
 * Returns `not_found` for 0 matches, `selected` for 1 match, and `ambiguous` for 2+ matches.
 */
export function selectCandidate<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
): SelectionResult<T> {
  const matches = items.filter(predicate);
  if (matches.length === 0) return { kind: "not_found" };
  if (matches.length === 1) return { kind: "selected", item: matches[0] };
  return { kind: "ambiguous", candidates: matches };
}

function defaultCompare<K extends string | number>(a: K, b: K): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Selects the unique item with the greatest `orderKey`.
 * Returns `not_found` for empty inputs, `selected` when a single item strictly leads,
 * and `ambiguous` when multiple items tie for the maximum key or any key is missing/non-finite.
 */
export function selectLatest<T, K extends string | number>(
  items: readonly T[],
  orderKey: (item: T) => K | null | undefined,
  compare: (a: K, b: K) => number = defaultCompare,
): SelectionResult<T> {
  if (items.length === 0) return { kind: "not_found" };

  let bestKey: K | undefined;
  let bestItems: T[] = [];

  for (const item of items) {
    const key = orderKey(item);
    if (key === null || key === undefined || (typeof key === "number" && !Number.isFinite(key))) {
      return { kind: "ambiguous", candidates: [...items] };
    }
    if (bestKey === undefined) {
      bestKey = key;
      bestItems = [item];
      continue;
    }
    const cmp = compare(key, bestKey);
    if (!Number.isFinite(cmp)) {
      return { kind: "ambiguous", candidates: [...items] };
    }
    if (cmp > 0) {
      bestKey = key;
      bestItems = [item];
    } else if (cmp === 0) {
      bestItems.push(item);
    }
  }

  if (bestItems.length === 0) return { kind: "not_found" };
  if (bestItems.length === 1) return { kind: "selected", item: bestItems[0] };
  return { kind: "ambiguous", candidates: bestItems };
}
