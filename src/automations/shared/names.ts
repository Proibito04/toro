/**
 * Reusable control-name stability checks and offline lexical similarity scoring.
 */

/**
 * Returns false for a label that may hold private, volatile, or injected data (long numbers,
 * currency symbols, emails, URLs, control chars, or unapproved placeholders).
 */
export function isStableName(name: string, allowedPlaceholders?: readonly string[] | RegExp): boolean {
  let rest = name;
  if (allowedPlaceholders instanceof RegExp) {
    rest = name.replace(allowedPlaceholders, "");
  } else if (allowedPlaceholders?.length) {
    for (const key of allowedPlaceholders) rest = rest.replaceAll(`{${key}}`, "");
  }
  return name.length <= 80 && /\p{L}/u.test(rest) && !/[{}@\p{Cc}\p{Sc}]|:\/\/|\d{3}|\d[.,]\d/u.test(rest);
}

/** Extracts lowercase words (length >= 3) and character trigrams for lightweight lexical matching. */
export function textFeatures(text: string): Set<string> {
  const grams = new Set<string>();
  for (const word of text.toLowerCase().split(/[^\p{L}]+/u)) {
    if (word.length < 3) continue;
    grams.add(word);
    for (let i = 0; i + 3 <= word.length; ++i) grams.add(word.slice(i, i + 3));
  }
  return grams;
}

/**
 * Builds an offline nearest-neighbour cosine similarity scorer against a fixed list of example labels.
 * Returns a score in [0, 1] (0 when the query or corpus has no usable features).
 */
export function nearest(examples: readonly string[]): (text: string) => number {
  const corpus = examples.map(textFeatures).filter((sample) => sample.size > 0);
  return (text: string) => {
    const query = textFeatures(text);
    if (!query.size || !corpus.length) return 0;
    return Math.max(
      ...corpus.map(
        (sample) => [...query].filter((gram) => sample.has(gram)).length / Math.sqrt(query.size * sample.size),
      ),
    );
  };
}
