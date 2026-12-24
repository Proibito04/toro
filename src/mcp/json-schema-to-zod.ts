import { z, type ZodRawShape, type ZodTypeAny } from "zod";

function jsonPropertyToZod(prop: Record<string, unknown>): ZodTypeAny {
  const description = typeof prop.description === "string" ? prop.description : undefined;
  let schema: ZodTypeAny;

  if (Array.isArray(prop.enum) && prop.enum.length > 0 && prop.enum.every((v) => typeof v === "string")) {
    schema = z.enum(prop.enum as [string, ...string[]]);
  } else {
    switch (prop.type) {
      case "string":
        schema = z.string();
        break;
      case "number":
      case "integer":
        schema = z.number();
        break;
      case "boolean":
        schema = z.boolean();
        break;
      case "array": {
        const items =
          prop.items && typeof prop.items === "object"
            ? jsonPropertyToZod(prop.items as Record<string, unknown>)
            : z.unknown();
        schema = z.array(items);
        break;
      }
      case "object":
        schema = z.record(z.unknown());
        break;
      default:
        schema = z.unknown();
        break;
    }
  }

  return description ? schema.describe(description) : schema;
}

/**
 * Converts a JSON Schema object (as returned by external MCP `listTools()`) into a ZodRawShape
 * suitable for `McpServer.tool(name, desc, shape, handler)`.
 */
export function jsonSchemaToZodShape(inputSchema: Record<string, unknown>): ZodRawShape {
  const shape: ZodRawShape = {};
  const properties =
    inputSchema.properties && typeof inputSchema.properties === "object"
      ? (inputSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : []
  );

  for (const [key, prop] of Object.entries(properties)) {
    const base = jsonPropertyToZod(prop ?? {});
    shape[key] = requiredSet.has(key) ? base : base.optional();
  }
  return shape;
}

const promptAnnotations = new Set([
  "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
  "$schema", "$id", "$comment", "$defs", "definitions",
]);

/** Only for the prompt. External tools can constrain a property without declaring a type. */
function describePromptType(value: unknown, grouped = false): string {
  if (value === true) return "any";
  if (value === false) return "never";
  if (!value || typeof value !== "object") return "unknown";
  const schema = value as Record<string, unknown>;
  const join = (types: string[], operator = " | ") => {
    const text = types.join(operator);
    return grouped && types.length > 1 ? `(${text})` : text;
  };
  // A sibling type alone cannot express the exclusions in oneOf.
  if (!("oneOf" in schema)) {
    if ("const" in schema) return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum)) return join(schema.enum.map(v => JSON.stringify(v))) || "never";
    if (Array.isArray(schema.type)) return join(schema.type) || "never";
    if (typeof schema.type === "string") return schema.type;
  }

  const constraints = Object.entries(schema).filter(([key]) => !promptAnnotations.has(key));
  if (!constraints.length) return "any";
  if (schema.properties && typeof schema.properties === "object" &&
      constraints.every(([key]) => key === "properties" || key === "required")) {
    return `{ ${summarizeJsonSchemaParams(schema)} }`;
  }
  if (constraints.length === 1) {
    const [key, constraint] = constraints[0];
    if ((key === "anyOf" || key === "oneOf") && Array.isArray(constraint)) {
      if (constraint.length === 1) return describePromptType(constraint[0], grouped);
      if (key === "oneOf") {
        // Only flatten obviously disjoint choices. Integers also match number.
        const types = constraint.map(option => option?.type === "integer" ? "number" : option?.type);
        const values = constraint.map(option => option?.const);
        const distinctTypes = types.every(t => typeof t === "string") && new Set(types).size === types.length;
        const distinctLiterals = values.every(v => v === null || ["string", "number", "boolean"].includes(typeof v))
          && new Set(values).size === values.length;
        if (!distinctTypes && !distinctLiterals) return JSON.stringify({ oneOf: constraint });
      }
      const options = constraint.map(option => describePromptType(option));
      return options.includes("any") ? "any" : join(options) || "never";
    }
    if (key === "allOf" && Array.isArray(constraint)) {
      const parts = constraint.map(option => describePromptType(option, true)).filter(type => type !== "any");
      return join(parts, " & ") || "any";
    }
    if (key === "items") return `${describePromptType(constraint, true)}[]`;
    if (key === "additionalProperties") return `Record<string, ${describePromptType(constraint)}>`;
  }
  // Keep other constraints (e.g. patterns, references and combined conditions) verbatim.
  return JSON.stringify(Object.fromEntries(constraints));
}

/**
 * Summarizes an external MCP JSON Schema into a concise parameter signature for LLM prompts.
 */
export function summarizeJsonSchemaParams(inputSchema: Record<string, unknown>): string {
  const properties =
    inputSchema.properties && typeof inputSchema.properties === "object"
      ? (inputSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : []
  );

  return Object.entries(properties)
    .map(([key, prop]) => {
      const opt = requiredSet.has(key) ? "" : "?";
      const typeStr = describePromptType(prop);
      const desc = typeof prop?.description === "string" ? ` /* ${prop.description} */` : "";
      return `${key}${opt}: ${typeStr}${desc}`;
    })
    .join(", ");
}

/**
 * Converts a ZodRawShape into an OpenAPI 3.1 / JSON Schema object for Custom GPT Actions.
 */
export function zodShapeToJsonSchema(shape: ZodRawShape): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const [key, zodType] of Object.entries(shape)) {
    const { jsonProp, optional } = unwrapZodToJsonProp(zodType);
    properties[key] = jsonProp;
    if (!optional) required.push(key);
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

function unwrapZodToJsonProp(schema: ZodTypeAny): {
  jsonProp: Record<string, unknown>;
  optional: boolean;
} {
  let current = schema;
  let optional = false;
  let description = schema.description;

  while (true) {
    const def = (current as { _def?: Record<string, unknown> })._def;
    const typeName = String(def?.typeName ?? "");
    if (typeName === "ZodOptional" || typeName === "ZodDefault") {
      optional = true;
      current = def!.innerType as ZodTypeAny;
      description = description ?? current.description;
      continue;
    }
    // A schema with an extra check (refine)
    if (typeName === "ZodEffects") {
      current = def!.schema as ZodTypeAny;
      description = description ?? current.description;
      continue;
    }
    if (typeName === "ZodNullable") {
      current = def!.innerType as ZodTypeAny;
      description = description ?? current.description;
      continue;
    }
    break;
  }

  const def = (current as { _def?: Record<string, unknown> })._def;
  const typeName = String(def?.typeName ?? "");
  let jsonProp: Record<string, unknown>;

  if (typeName === "ZodString") {
    jsonProp = { type: "string" };
  } else if (typeName === "ZodNumber") {
    jsonProp = { type: "number" };
  } else if (typeName === "ZodBoolean") {
    jsonProp = { type: "boolean" };
  } else if (typeName === "ZodEnum") {
    jsonProp = { type: "string", enum: (def?.values as string[]) ?? [] };
  } else if (typeName === "ZodArray") {
    const inner = unwrapZodToJsonProp(def!.type as ZodTypeAny);
    jsonProp = { type: "array", items: inner.jsonProp };
    if (current instanceof z.ZodArray && current._def.maxLength) jsonProp.maxItems = current._def.maxLength.value;
  } else if (current instanceof z.ZodObject) {
    jsonProp = zodShapeToJsonSchema(current.shape);
    if (current._def.unknownKeys === "strict") jsonProp.additionalProperties = false;
  } else if (current instanceof z.ZodUnion) {
    jsonProp = { anyOf: current.options.map((option: ZodTypeAny) => unwrapZodToJsonProp(option).jsonProp) };
  } else if (typeName === "ZodRecord") {
    jsonProp = { type: "object", additionalProperties: true };
  } else {
    jsonProp = { type: "string" };
  }

  if (description) {
    jsonProp.description = description;
  }

  return { jsonProp, optional };
}
