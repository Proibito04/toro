import { unwrapQueryError } from "./errors.js";

interface ClipOptions {
  whitespace?: "collapse" | "trim" | "trimEndOnCut";
  avoidSplitSurrogate?: boolean;
  /** Keep all max code units and append the suffix outside that budget. */
  append?: "ellipsis" | "count";
}

/** Limits are UTF-16 code units. By default the ellipsis takes the last one. */
export function clip(text: string, max: number, options: ClipOptions = {}): string {
  if (options.whitespace === "collapse") text = text.replace(/\s+/g, " ").trim();
  if (options.whitespace === "trim") text = text.trim();
  if (text.length > max) {
    let prefix = text.slice(0, options.append ? max : max - 1);
    if (options.avoidSplitSurrogate) prefix = prefix.replace(/[\uD800-\uDBFF]$/, "");
    if (options.whitespace === "trimEndOnCut") prefix = prefix.trimEnd();
    return options.append === "count" ? `${prefix}… [+${text.length - max} chars]` : `${prefix}…`;
  }
  return text;
}

/** An Error can have an empty message. Only other thrown values use the fallback. */
export function errorMessage(err: unknown, fallback?: string): string {
  const source = unwrapQueryError(err);
  return source instanceof Error ? source.message : fallback ?? String(source);
}
