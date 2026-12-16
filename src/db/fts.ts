/**
 * Converts arbitrary user input into a safe SQLite FTS5 MATCH expression.
 * Strips FTS5 syntax characters and wraps each token in quotes with prefix matching.
 */
export function toSafeFtsQuery(input: string, operator: "AND" | "OR" = "OR"): string | null {
  const tokens = input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);

  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(` ${operator} `);
}
