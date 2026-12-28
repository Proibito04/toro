import type {
  ReferenceIssue,
  WorkflowCondition,
  WorkflowStep,
  WorkflowTemplateContext,
  WorkflowTrigger,
} from "./types.js";

const TEMPLATE_GLOBAL = /\{\{\s*([^}]+?)\s*\}\}/g;
const TEMPLATE_EXACT = /^\{\{\s*([^}]+?)\s*\}\}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
export const BUILTIN_ROOTS = new Set(["parameters", "trigger", "previous", "steps", "run"]);

export interface ParsedExpression {
  raw: string;
  root: string;
  segments: Array<string | number>;
}

/**
 * Parses a dot/bracket path such as `parameters.mailbox`, `unanswered.length`, or `emails[0].subject`.
 * Returns null if the expression is empty or contains forbidden prototype keys.
 */
export function parsePathExpression(rawExpr: string): ParsedExpression | null {
  const expr = rawExpr.trim();
  if (!expr) return null;

  const segments: Array<string | number> = [];
  let i = 0;
  while (i < expr.length) {
    if (expr[i] === ".") {
      i++;
      if (i >= expr.length) return null;
    }
    if (expr[i] === "[") {
      const close = expr.indexOf("]", i + 1);
      if (close === -1) return null;
      const inside = expr.slice(i + 1, close).trim();
      if (/^\d+$/.test(inside)) {
        segments.push(Number(inside));
      } else if (
        (inside.startsWith('"') && inside.endsWith('"')) ||
        (inside.startsWith("'") && inside.endsWith("'"))
      ) {
        const key = inside.slice(1, -1);
        if (!key || FORBIDDEN_SEGMENTS.has(key)) return null;
        segments.push(key);
      } else {
        return null;
      }
      i = close + 1;
      continue;
    }

    let end = i;
    while (end < expr.length && expr[end] !== "." && expr[end] !== "[") end++;
    const token = expr.slice(i, end).trim();
    if (!token || FORBIDDEN_SEGMENTS.has(token)) return null;
    if (/^\d+$/.test(token) && segments.length > 0) {
      segments.push(Number(token));
    } else {
      segments.push(token);
    }
    i = end;
  }

  if (segments.length === 0 || typeof segments[0] !== "string") return null;
  return { raw: expr, root: segments[0], segments };
}

/** Returns all `{{...}}` expression bodies appearing inside a string. */
export function extractTemplateExpressions(text: string): string[] {
  const results: string[] = [];
  for (const match of text.matchAll(TEMPLATE_GLOBAL)) {
    const body = match[1]?.trim();
    if (body) results.push(body);
  }
  return results;
}

const TEMPLATE_TEST = /\{\{\s*[^}]+?\s*\}\}/;

/** True when a value contains at least one `{{...}}` placeholder anywhere inside it. */
export function containsTemplate(value: unknown): boolean {
  if (typeof value === "string") return TEMPLATE_TEST.test(value);
  if (Array.isArray(value)) return value.some(containsTemplate);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsTemplate);
  }
  return false;
}

/**
 * Resolves a path expression against a `WorkflowTemplateContext`.
 * Supports:
 * - `parameters.<key>`
 * - `trigger.<key>`
 * - `previous.<stepIdOrOutput>`
 * - `steps.<stepId>`
 * - `run.<key>`
 * - `<outputName>` (direct lookup in `ctx.outputs`, fallback to `ctx.steps`)
 */
export function resolveExpression(
  rawExpr: string,
  ctx: WorkflowTemplateContext,
): { found: boolean; value: unknown } {
  const parsed = parsePathExpression(rawExpr);
  if (!parsed) return { found: false, value: undefined };

  const [first, ...rest] = parsed.segments;
  let current: unknown;
  let hasRoot = false;

  switch (first) {
    case "parameters":
      current = ctx.parameters;
      hasRoot = true;
      break;
    case "trigger":
      current = ctx.trigger;
      hasRoot = ctx.trigger !== undefined;
      break;
    case "previous":
      current = ctx.previous;
      hasRoot = true;
      break;
    case "steps":
      current = ctx.steps;
      hasRoot = true;
      break;
    case "run":
      current = ctx.run;
      hasRoot = ctx.run !== undefined;
      break;
    default: {
      const rootKey = String(first);
      if (Object.hasOwn(ctx.outputs, rootKey)) {
        current = ctx.outputs[rootKey];
        hasRoot = true;
      } else if (Object.hasOwn(ctx.steps, rootKey)) {
        current = ctx.steps[rootKey];
        hasRoot = true;
      }
      break;
    }
  }

  if (!hasRoot) return { found: false, value: undefined };

  for (const seg of rest) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }
    if (typeof seg === "number") {
      if (!Array.isArray(current) || seg < 0 || seg >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[seg];
      continue;
    }
    if (FORBIDDEN_SEGMENTS.has(seg)) return { found: false, value: undefined };
    if (seg === "length" && (Array.isArray(current) || typeof current === "string")) {
      current = current.length;
      continue;
    }
    if (typeof current === "object" && Object.hasOwn(current as object, seg)) {
      current = (current as Record<string, unknown>)[seg];
      continue;
    }
    return { found: false, value: undefined };
  }

  return { found: true, value: current };
}

function stringifyInterpolated(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * Resolves a string template.
 * - If the entire string is a single `{{expr}}`, preserves the resolved typed value (array, object, number, boolean).
 * - If mixed with literal text (or multiple expressions), returns an interpolated string.
 */
export function resolveTemplateString(
  template: string,
  ctx: WorkflowTemplateContext,
  missingRefs: string[] = [],
): unknown {
  const exact = TEMPLATE_EXACT.exec(template.trim());
  if (exact && template.trim() === template) {
    const expr = exact[1]!.trim();
    const { found, value } = resolveExpression(expr, ctx);
    if (!found) {
      missingRefs.push(expr);
      return undefined;
    }
    return value;
  }

  if (!template.includes("{{")) return template;

  return template.replace(TEMPLATE_GLOBAL, (_full, rawExpr: string) => {
    const expr = rawExpr.trim();
    const { found, value } = resolveExpression(expr, ctx);
    if (!found) {
      missingRefs.push(expr);
      return "";
    }
    return stringifyInterpolated(value);
  });
}

/** Recursively resolves all `{{...}}` expressions inside an arbitrary JSON value. */
export function resolveTemplates<T>(
  value: T,
  ctx: WorkflowTemplateContext,
): { resolved: T; missingRefs: string[] } {
  const missingRefs: string[] = [];

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return resolveTemplateString(node, ctx, missingRefs);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };

  return { resolved: walk(value) as T, missingRefs };
}

function collectStringTemplates(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    for (const expr of extractTemplateExpressions(value)) {
      out.push(expr);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringTemplates(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) collectStringTemplates(child, out);
  }
}

const CONDITION_KEYWORDS = new Set([
  "and", "or", "not", "true", "false", "null",
  "equals", "not_equals", "contains", "not_contains",
  "starts_with", "ends_with", "gt", "gte", "lt", "lte",
  "exists", "not_exists", "empty", "not_empty",
  "truthy", "falsy", "changed",
]);

function collectConditionRefs(condition: WorkflowCondition | undefined, out: string[]): void {
  if (condition === undefined) return;
  if (typeof condition === "string") {
    const templates = extractTemplateExpressions(condition);
    if (templates.length > 0) {
      out.push(...templates);
    }
    // Strip {{...}} templates and quoted string literals (preserving escapes), then collect
    // any remaining bare identifier paths so mixed conditions are validated completely.
    const stripped = condition
      .replace(TEMPLATE_GLOBAL, " ")
      .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, " ");
    for (const match of stripped.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+|\[\d+\])*)\b/g)) {
      const candidate = match[1]!;
      if (!CONDITION_KEYWORDS.has(candidate.toLowerCase())) {
        out.push(candidate);
      }
    }
    return;
  }
  // Action inputs may still be malformed during draft validation.
  if (!condition || typeof condition !== "object") return;
  if ("and" in condition) {
    if (Array.isArray(condition.and)) for (const sub of condition.and) collectConditionRefs(sub, out);
    return;
  }
  if ("or" in condition) {
    if (Array.isArray(condition.or)) for (const sub of condition.or) collectConditionRefs(sub, out);
    return;
  }
  if ("not" in condition) {
    collectConditionRefs(condition.not, out);
    return;
  }
  // StructuredCondition
  if (typeof condition.field !== "string") return;
  const fieldTemplates = extractTemplateExpressions(condition.field);
  if (fieldTemplates.length > 0) {
    out.push(...fieldTemplates);
  } else if (condition.field.trim()) {
    out.push(condition.field.trim());
  }
  if (condition.value !== undefined) {
    collectStringTemplates(condition.value, out);
  }
}

/**
 * Static reference analyzer for a workflow checklist.
 * Checks every `{{ref}}` across all step fields and `when` conditions, detecting:
 * - Duplicate step IDs
 * - Duplicate output variable names
 * - Reserved output variable names
 * - Self-references
 * - Forward references (referencing a step/output produced later in the checklist), highlighting BOTH steps
 * - Undefined output references (e.g. after editing/deleting an upstream step)
 * - Undefined top-level parameter references
 */
export function validateWorkflowReferences(
  checklist: WorkflowStep[],
  parameters: Record<string, unknown> = {},
  _trigger?: WorkflowTrigger,
): ReferenceIssue[] {
  const issues: ReferenceIssue[] = [];

  // Map output name -> all producer indices, and stepId -> indices
  const outputProducers = new Map<string, Array<{ stepId: string; stepIndex: number }>>();
  const stepIndices = new Map<string, number[]>();

  checklist.forEach((step, idx) => {
    const existingIds = stepIndices.get(step.id) ?? [];
    if (existingIds.length > 0) {
      const firstIndex = existingIds[0]!;
      issues.push({
        code: "duplicate_step_id",
        severity: "error",
        message: `Duplicate step id "${step.id}" at step ${idx + 1} (already used at step ${firstIndex + 1}).`,
        fixHint: `Rename step ${idx + 1} so every step has a unique id.`,
        stepId: step.id,
        stepIndex: idx,
        relatedStepId: checklist[firstIndex]!.id,
        relatedStepIndex: firstIndex,
        reference: step.id,
      });
    }
    existingIds.push(idx);
    stepIndices.set(step.id, existingIds);

    if (step.output) {
      if (BUILTIN_ROOTS.has(step.output)) {
        issues.push({
          code: "reserved_output_name",
          severity: "error",
          message: `Step "${step.id}" cannot use reserved output name "${step.output}".`,
          fixHint: `Choose a different output name instead of "${step.output}" (reserved: ${[...BUILTIN_ROOTS].join(", ")}).`,
          stepId: step.id,
          stepIndex: idx,
          reference: step.output,
        });
      }
      const producers = outputProducers.get(step.output) ?? [];
      if (producers.length > 0) {
        const first = producers[0]!;
        issues.push({
          code: "duplicate_output",
          severity: "error",
          message: `Output "${step.output}" is declared by both step "${first.stepId}" (#${first.stepIndex + 1}) and step "${step.id}" (#${idx + 1}).`,
          fixHint: `Rename the output of step "${step.id}" or "${first.stepId}" so each step writes to a unique variable.`,
          stepId: step.id,
          stepIndex: idx,
          relatedStepId: first.stepId,
          relatedStepIndex: first.stepIndex,
          reference: step.output,
        });
      }
      producers.push({ stepId: step.id, stepIndex: idx });
      outputProducers.set(step.output, producers);
    }
  });

  // Walk steps in execution order and validate every reference
  const availableOutputs = new Map<string, { stepId: string; stepIndex: number }>();
  const completedSteps = new Map<string, number>();

  for (let idx = 0; idx < checklist.length; idx++) {
    const step = checklist[idx]!;
    const refs: string[] = [];
    if (step.action === "control.condition") {
      collectConditionRefs((step.condition ?? step.inputs?.condition) as WorkflowCondition | undefined, refs);
    }

    for (const [key, value] of Object.entries(step)) {
      if (key === "when") {
        collectConditionRefs(step.when, refs);
      } else if (key !== "id" && key !== "output") {
        collectStringTemplates(value, refs);
      }
    }

    const seenInStep = new Set<string>();
    for (const rawRef of refs) {
      if (seenInStep.has(rawRef)) continue;
      seenInStep.add(rawRef);

      const parsed = parsePathExpression(rawRef);
      if (!parsed) {
        issues.push({
          code: "undefined_reference",
          severity: "error",
          message: `Step "${step.id}" contains an invalid template reference "{{${rawRef}}}".`,
          fixHint: `Use a valid dot-path expression such as "{{parameters.name}}" or "{{step_output}}".`,
          stepId: step.id,
          stepIndex: idx,
          reference: rawRef,
        });
        continue;
      }

      const { root, segments } = parsed;

      if (root === "parameters") {
        const paramKey = segments[1];
        if (typeof paramKey === "string" && !Object.hasOwn(parameters, paramKey)) {
          issues.push({
            code: "undefined_parameter",
            severity: "error",
            message: `Step "${step.id}" references parameter "${paramKey}" ("{{${rawRef}}}"), which is not defined in workflow parameters.`,
            fixHint: `Add "${paramKey}" to the workflow's parameters object or update "{{${rawRef}}}" in step "${step.id}".`,
            stepId: step.id,
            stepIndex: idx,
            reference: rawRef,
          });
        }
        continue;
      }

      if (root === "trigger" || root === "previous" || root === "run") {
        continue;
      }

      if (root === "steps") {
        const targetStepId = typeof segments[1] === "string" ? segments[1] : null;
        if (!targetStepId) continue;
        if (targetStepId === step.id) {
          issues.push({
            code: "self_reference",
            severity: "error",
            message: `Step "${step.id}" references its own output via "{{${rawRef}}}".`,
            fixHint: `Reference an earlier step's output instead of "${step.id}".`,
            stepId: step.id,
            stepIndex: idx,
            relatedStepId: step.id,
            relatedStepIndex: idx,
            reference: rawRef,
          });
          continue;
        }
        if (completedSteps.has(targetStepId)) continue;
        const targetIndices = stepIndices.get(targetStepId);
        if (targetIndices && targetIndices.some((ti) => ti > idx)) {
          const producerIdx = targetIndices.find((ti) => ti > idx)!;
          issues.push({
            code: "forward_reference",
            severity: "error",
            message: `Step "${step.id}" (#${idx + 1}) references "{{${rawRef}}}" from step "${targetStepId}" (#${producerIdx + 1}), which runs later.`,
            fixHint: `Move step "${targetStepId}" before "${step.id}", or update "{{${rawRef}}}" in "${step.id}".`,
            stepId: step.id,
            stepIndex: idx,
            relatedStepId: targetStepId,
            relatedStepIndex: producerIdx,
            reference: rawRef,
          });
        } else {
          issues.push({
            code: "undefined_reference",
            severity: "error",
            message: `Step "${step.id}" references unknown step "${targetStepId}" in "{{${rawRef}}}".`,
            fixHint: `Update "{{${rawRef}}}" to reference an existing earlier step or restore step "${targetStepId}".`,
            stepId: step.id,
            stepIndex: idx,
            reference: rawRef,
          });
        }
        continue;
      }

      // Direct output variable reference
      if (availableOutputs.has(root)) continue;

      if (step.output === root) {
        issues.push({
          code: "self_reference",
          severity: "error",
          message: `Step "${step.id}" references its own output "${root}" ("{{${rawRef}}}") before producing it.`,
          fixHint: `Use an output from a previous step instead of "${root}".`,
          stepId: step.id,
          stepIndex: idx,
          relatedStepId: step.id,
          relatedStepIndex: idx,
          reference: rawRef,
        });
        continue;
      }

      const producers = outputProducers.get(root);
      if (producers && producers.some((p) => p.stepIndex > idx)) {
        const later = producers.find((p) => p.stepIndex > idx)!;
        issues.push({
          code: "forward_reference",
          severity: "error",
          message: `Step "${step.id}" (#${idx + 1}) uses "{{${rawRef}}}", but "${root}" is produced later by step "${later.stepId}" (#${later.stepIndex + 1}).`,
          fixHint: `Move step "${later.stepId}" before step "${step.id}", or change "{{${rawRef}}}" in step "${step.id}" to an earlier output.`,
          stepId: step.id,
          stepIndex: idx,
          relatedStepId: later.stepId,
          relatedStepIndex: later.stepIndex,
          reference: rawRef,
        });
        continue;
      }

      // Also check if user referenced a later step by its step id directly
      const laterStepIdx = stepIndices.get(root)?.find((si) => si > idx);
      if (laterStepIdx !== undefined) {
        const laterStep = checklist[laterStepIdx]!;
        issues.push({
          code: "forward_reference",
          severity: "error",
          message: `Step "${step.id}" (#${idx + 1}) references "{{${rawRef}}}", which belongs to later step "${laterStep.id}" (#${laterStepIdx + 1}).`,
          fixHint: `Move step "${laterStep.id}" before step "${step.id}", or update "{{${rawRef}}}".`,
          stepId: step.id,
          stepIndex: idx,
          relatedStepId: laterStep.id,
          relatedStepIndex: laterStepIdx,
          reference: rawRef,
        });
        continue;
      }

      if (completedSteps.has(root)) continue;

      issues.push({
        code: "undefined_reference",
        severity: "error",
        message: `Step "${step.id}" (#${idx + 1}) references undefined output "${root}" ("{{${rawRef}}}").`,
        fixHint: `Add an earlier step with output "${root}", or update "{{${rawRef}}}" in step "${step.id}" to match an existing output.`,
        stepId: step.id,
        stepIndex: idx,
        reference: rawRef,
      });
    }

    if (step.output && !availableOutputs.has(step.output)) {
      availableOutputs.set(step.output, { stepId: step.id, stepIndex: idx });
    }
    completedSteps.set(step.id, idx);
  }

  return issues;
}
