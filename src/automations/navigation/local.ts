import type { Navigator } from "./agent.js";

/** A small, offline nearest-neighbour policy for the bill pilot. It can rank already
 * authorized downloads and named filters, never add a route, infer identifiers or propose side effects. */
const examples = [
  "Scarica fattura",
  "Scarica la bolletta",
  "Download PDF",
  "Download invoice",
  "Ricevi documento",
  "Esporta PDF",
  "Salva bolletta",
  "Ottieni copia",
  "Stampa fattura",
  "Visualizza documento",
];

function features(text: string) {
  const grams = new Set<string>();
  for (const word of text.toLowerCase().split(/[^\p{L}]+/u)) {
    if (word.length < 3) continue;
    grams.add(word);
    for (let i = 0; i + 3 <= word.length; ++i) grams.add(word.slice(i, i + 3));
  }
  return grams;
}
export function nearest(examples: string[]) {
  const corpus = examples.map(features).filter((sample) => sample.size);
  return (text: string) => {
    const query = features(text);
    if (!query.size || !corpus.length) return 0;
    return Math.max(
      ...corpus.map((sample) => [...query].filter((g) => sample.has(g)).length / Math.sqrt(query.size * sample.size)),
    );
  };
}
const similarity = nearest(examples);

export const localNavigator: Navigator = {
  async propose(controls, signal, previous) {
    signal.throwIfAborted();
    const ranked = controls
      .filter((c) => c.action === "download")
      .map((c) => ({ ref: c.ref, score: similarity(c.name) }))
      .sort((a, b) => b.score - a.score);
    if (!ranked.length) {
      // The adapter binds both the filter name and its value. This policy sees only the name.
      const fields = controls.filter((c) => c.input && ["select", "fill"].includes(c.action));
      const apply = controls.filter(
        (c) => c.action === "click" && /^(mostra|filtra|cerca|show|apply|search)$/i.test(c.name),
      );
      if (fields.length === 1 && previous !== "select" && previous !== "fill") {
        const { action, ref, input } = fields[0];
        return { action: action === "select" ? "select" : "fill", ref, input };
      }
      if (apply.length === 1) return { action: "click", ref: apply[0].ref };
      return { action: "close" };
    }
    if (ranked[0].score < 0.3 || ranked[0].score - (ranked[1]?.score ?? 0) < 0.15) {
      return { action: "close" };
    }
    return { action: "download", ref: ranked[0].ref };
  },
};
