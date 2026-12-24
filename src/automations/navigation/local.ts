import { nearest } from "../shared/names.js";
import type { Navigator } from "./agent.js";

export { nearest };

/**
 * A small, offline nearest-neighbour policy for authorized document download controls.
 * It can rank already authorized downloads and named filters, never add a route, infer identifiers,
 * or propose side effects.
 */
const examples = [
  "Scarica fattura",
  "Scarica documento",
  "Download PDF",
  "Download invoice",
  "Ricevi documento",
  "Esporta PDF",
  "Salva documento",
  "Ottieni copia",
  "Stampa fattura",
  "Visualizza documento",
];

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
