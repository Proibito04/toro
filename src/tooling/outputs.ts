import { z } from "zod";
import { reminderOutputs } from "../contracts/reminder.js";

/** Result names and the schema of each one. Every domain exports one of these maps. */
export type OutputSchemas = Readonly<Record<string, z.ZodTypeAny>>;

/** What a caller may see of a failed call. */
export const toolErrorSchema = z.object({ code: z.string(), message: z.string() }).strict();

/** Every result Toro can produce. A domain adds its map here, once its contracts exist. */
export const outputSchemas = {
  ...reminderOutputs,
  tool_error: toolErrorSchema,
} as const;

/*
 * The types below read the map above by default, so a new domain needs no change to them.
 * `Schemas` selects another map, such as that of a single domain.
 */

export type ToolResultType<Schemas extends OutputSchemas = typeof outputSchemas> = keyof Schemas & string;

/** A result name with its own schema. For several names it is a union of such pairs. */
export type ToolOutput<
  Schemas extends OutputSchemas = typeof outputSchemas,
  Type extends ToolResultType<Schemas> = ToolResultType<Schemas>,
> = { [K in Type]: { readonly type: K; readonly schema: Schemas[K] } }[Type];

/** Builds the `outputFor` of one map. */
export function outputSelector<Schemas extends OutputSchemas>(schemas: Schemas) {
  return <Type extends ToolResultType<Schemas>>(type: Type): ToolOutput<Schemas, Type> =>
    ({ type, schema: schemas[type] });
}

/** The output contract of a tool, by result name. */
export const outputFor = outputSelector(outputSchemas);
