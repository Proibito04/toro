import {
  extractTemplateExpressions,
  resolveExpression,
  resolveTemplateString,
} from "./context.js";
import type {
  ConditionOperator,
  StructuredCondition,
  WorkflowCondition,
  WorkflowTemplateContext,
} from "./types.js";

export const CONDITION_OPERATORS: readonly ConditionOperator[] = [
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "exists",
  "not_exists",
  "empty",
  "not_empty",
  "truthy",
  "falsy",
  "changed",
];

const UNARY_OPS = new Set<ConditionOperator>([
  "exists",
  "not_exists",
  "empty",
  "not_empty",
  "truthy",
  "falsy",
  "changed",
]);

const BINARY_SYMBOL_TO_OP: Record<string, ConditionOperator> = {
  "==": "equals",
  "===": "equals",
  "!=": "not_equals",
  "!==": "not_equals",
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
};

const BINARY_WORD_OPS = new Set<ConditionOperator>([
  "equals",
  "not_equals",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
]);

type Token =
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "and" }
  | { type: "or" }
  | { type: "not" }
  | { type: "symbol"; value: string }
  | { type: "template"; value: string }
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "null" }
  | { type: "ident"; value: string };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i++;
      continue;
    }
    if (input.startsWith("{{", i)) {
      const end = input.indexOf("}}", i + 2);
      if (end === -1) throw new Error("Unterminated template expression in condition");
      const body = input.slice(i + 2, end).trim();
      if (!body) throw new Error("Empty template expression in condition");
      tokens.push({ type: "template", value: body });
      i = end + 2;
      continue;
    }
    if (input.startsWith("&&", i)) {
      tokens.push({ type: "and" });
      i += 2;
      continue;
    }
    if (input.startsWith("||", i)) {
      tokens.push({ type: "or" });
      i += 2;
      continue;
    }
    let matchedSym = false;
    for (const sym of ["===", "!==", "==", "!=", ">=", "<=", ">", "<"]) {
      if (input.startsWith(sym, i)) {
        tokens.push({ type: "symbol", value: sym });
        i += sym.length;
        matchedSym = true;
        break;
      }
    }
    if (matchedSym) continue;
    if (ch === "!") {
      tokens.push({ type: "not" });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let str = "";
      i++;
      let closed = false;
      while (i < input.length) {
        const c = input[i]!;
        if (c === "\\" && i + 1 < input.length) {
          str += input[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        str += c;
        i++;
      }
      if (!closed) throw new Error("Unterminated string literal in condition");
      tokens.push({ type: "string", value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && i + 1 < input.length && /[0-9]/.test(input[i + 1]!))) {
      let end = i + 1;
      while (end < input.length && /[0-9.]/.test(input[end]!)) end++;
      const num = Number(input.slice(i, end));
      if (!Number.isFinite(num)) throw new Error(`Invalid number in condition: ${input.slice(i, end)}`);
      tokens.push({ type: "number", value: num });
      i = end;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < input.length && /[a-zA-Z0-9_.\[\]]/.test(input[end]!)) end++;
      const raw = input.slice(i, end);
      const lower = raw.toLowerCase();
      if (lower === "and") tokens.push({ type: "and" });
      else if (lower === "or") tokens.push({ type: "or" });
      else if (lower === "not") tokens.push({ type: "not" });
      else if (lower === "true") tokens.push({ type: "boolean", value: true });
      else if (lower === "false") tokens.push({ type: "boolean", value: false });
      else if (lower === "null") tokens.push({ type: "null" });
      else tokens.push({ type: "ident", value: raw });
      i = end;
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in condition`);
  }

  return tokens;
}

/**
 * Parses a safe string condition shorthand into a structured `WorkflowCondition` AST.
 * Pure deterministic tokenizer + recursive-descent parser (no `eval` or `Function`).
 */
export function parseStringCondition(expr: string): WorkflowCondition {
  const trimmed = expr.trim();
  if (!trimmed) throw new Error("Condition expression cannot be empty");
  const tokens = tokenize(trimmed);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const parseOr = (): WorkflowCondition => {
    const items: WorkflowCondition[] = [parseAnd()];
    while (peek()?.type === "or") {
      next();
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0]! : { or: items };
  };

  const parseAnd = (): WorkflowCondition => {
    const items: WorkflowCondition[] = [parseUnary()];
    while (peek()?.type === "and") {
      next();
      items.push(parseUnary());
    }
    return items.length === 1 ? items[0]! : { and: items };
  };

  const parseUnary = (): WorkflowCondition => {
    if (peek()?.type === "not") {
      next();
      return { not: parseUnary() };
    }
    if (peek()?.type === "lparen") {
      next();
      const inner = parseOr();
      if (next()?.type !== "rparen") throw new Error("Missing closing parenthesis in condition");
      return inner;
    }
    return parsePredicate();
  };

  const parseLiteralOrTemplate = (): unknown => {
    const tok = next();
    if (!tok) throw new Error("Expected comparison value in condition");
    switch (tok.type) {
      case "string":
        return tok.value;
      case "number":
        return tok.value;
      case "boolean":
        return tok.value;
      case "null":
        return null;
      case "template":
        return `{{${tok.value}}}`;
      case "ident":
        return `{{${tok.value}}}`;
      default:
        throw new Error(`Unexpected token "${tok.type}" as comparison value in condition`);
    }
  };

  const parsePredicate = (): StructuredCondition => {
    const left = next();
    if (!left || (left.type !== "template" && left.type !== "ident")) {
      throw new Error("Condition predicate must start with a field or {{expression}}");
    }
    const field = left.value;
    const opTok = peek();

    if (!opTok || opTok.type === "and" || opTok.type === "or" || opTok.type === "rparen") {
      return { field, op: "truthy" };
    }

    if (opTok.type === "symbol") {
      next();
      const op = BINARY_SYMBOL_TO_OP[opTok.value];
      if (!op) throw new Error(`Unsupported operator "${opTok.value}"`);
      return { field, op, value: parseLiteralOrTemplate() };
    }

    if (opTok.type === "ident") {
      const lower = opTok.value.toLowerCase() as ConditionOperator;
      if (UNARY_OPS.has(lower)) {
        next();
        return { field, op: lower };
      }
      if (BINARY_WORD_OPS.has(lower)) {
        next();
        return { field, op: lower, value: parseLiteralOrTemplate() };
      }
    }

    throw new Error(`Unexpected token after "${field}" in condition`);
  };

  const ast = parseOr();
  if (pos < tokens.length) {
    throw new Error("Unexpected trailing tokens in condition expression");
  }
  return ast;
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => deepEqual(v, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keysA = Object.keys(a as object);
    const keysB = Object.keys(b as object);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) =>
        Object.hasOwn(b as object, k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

function toComparableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && /^\d{4}-\d{2}-\d{2}/.test(value.trim())) return ms;
  }
  return null;
}

function previewVal(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.slice(0, 60));
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `Array(${value.length})`;
  return JSON.stringify(value).slice(0, 80);
}

function resolveField(field: string, ctx: WorkflowTemplateContext): { path: string; found: boolean; value: unknown } {
  const exprs = extractTemplateExpressions(field);
  const path = exprs.length === 1 && field.trim().startsWith("{{") && field.trim().endsWith("}}")
    ? exprs[0]!
    : field.trim();
  const { found, value } = resolveExpression(path, ctx);
  return { path, found, value };
}

function evaluateStructured(
  cond: StructuredCondition,
  ctx: WorkflowTemplateContext,
): { matched: boolean; reason: string } {
  const { path, found, value: left } = resolveField(cond.field, ctx);
  const right =
    typeof cond.value === "string" && cond.value.includes("{{")
      ? resolveTemplateString(cond.value, ctx)
      : cond.value;

  let matched = false;
  switch (cond.op) {
    case "exists":
      matched = found && left !== null && left !== undefined;
      break;
    case "not_exists":
      matched = !found || left === null || left === undefined;
      break;
    case "empty":
      matched = isEmptyValue(left);
      break;
    case "not_empty":
      matched = !isEmptyValue(left);
      break;
    case "truthy":
      matched = Boolean(left);
      break;
    case "falsy":
      matched = !left;
      break;
    case "equals":
      matched = deepEqual(left, right);
      break;
    case "not_equals":
      matched = !deepEqual(left, right);
      break;
    case "contains":
      if (Array.isArray(left)) {
        matched = left.some((item) => deepEqual(item, right));
      } else if (typeof left === "string" && right !== undefined && right !== null) {
        matched = left.toLowerCase().includes(String(right).toLowerCase());
      } else {
        matched = false;
      }
      break;
    case "not_contains":
      if (Array.isArray(left)) {
        matched = !left.some((item) => deepEqual(item, right));
      } else if (typeof left === "string" && right !== undefined && right !== null) {
        matched = !left.toLowerCase().includes(String(right).toLowerCase());
      } else {
        matched = true;
      }
      break;
    case "starts_with":
      matched =
        typeof left === "string" &&
        right !== undefined &&
        right !== null &&
        left.toLowerCase().startsWith(String(right).toLowerCase());
      break;
    case "ends_with":
      matched =
        typeof left === "string" &&
        right !== undefined &&
        right !== null &&
        left.toLowerCase().endsWith(String(right).toLowerCase());
      break;
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const a = toComparableNumber(left);
      const b = toComparableNumber(right);
      if (a === null || b === null) {
        matched = false;
      } else if (cond.op === "gt") matched = a > b;
      else if (cond.op === "gte") matched = a >= b;
      else if (cond.op === "lt") matched = a < b;
      else matched = a <= b;
      break;
    }
    case "changed": {
      if (typeof left === "boolean") {
        matched = left;
      } else if (left && typeof left === "object" && "changed" in left && typeof (left as { changed?: unknown }).changed === "boolean") {
        matched = (left as { changed: boolean }).changed;
      } else {
        // `steps.fetch` and `fetch` name the same output. Earlier outputs are stored without the prefix.
        const prev = resolveExpression(`previous.${path.replace(/^steps\./, "")}`, ctx);
        matched = !prev.found || !deepEqual(left, prev.value);
      }
      break;
    }
  }

  const rhsText = UNARY_OPS.has(cond.op) ? "" : ` ${previewVal(right)}`;
  return {
    matched,
    reason: `${path} (${previewVal(left)}) ${cond.op}${rhsText} => ${matched ? "matched" : "not matched"}`,
  };
}

/**
 * Pure deterministic condition evaluator. Never uses `eval` or `new Function`.
 */
export function evaluateCondition(
  condition: WorkflowCondition,
  context: WorkflowTemplateContext,
): { matched: boolean; reason: string } {
  if (typeof condition === "string") {
    const parsed = parseStringCondition(condition);
    return evaluateCondition(parsed, context);
  }
  if ("and" in condition) {
    const reasons: string[] = [];
    for (const sub of condition.and) {
      const res = evaluateCondition(sub, context);
      reasons.push(res.reason);
      if (!res.matched) {
        return { matched: false, reason: `AND failed: ${res.reason}` };
      }
    }
    return { matched: true, reason: `AND matched (${reasons.join("; ")})` };
  }
  if ("or" in condition) {
    const reasons: string[] = [];
    for (const sub of condition.or) {
      const res = evaluateCondition(sub, context);
      reasons.push(res.reason);
      if (res.matched) {
        return { matched: true, reason: `OR matched: ${res.reason}` };
      }
    }
    return { matched: false, reason: `OR failed (${reasons.join("; ")})` };
  }
  if ("not" in condition) {
    const inner = evaluateCondition(condition.not, context);
    return {
      matched: !inner.matched,
      reason: `NOT (${inner.reason}) => ${!inner.matched ? "matched" : "not matched"}`,
    };
  }
  return evaluateStructured(condition, context);
}
