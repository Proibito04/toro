/**
 * Compile-time cases for src/tooling. Nothing here runs: `npm test` skips *.test-d.ts files.
 * The contracts are made up. To check them:
 *
 *   node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck \
 *     --target ES2023 --module NodeNext --moduleResolution NodeNext tests/tooling.test-d.ts
 */
import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { outputFor, outputSelector, toolErrorSchema, type ToolOutput, type ToolResultType } from "../src/tooling/outputs.js";
import type {
  AnyToolResult, Tool, ToolCall, ToolDefinition, ToolExecutionContext, ToolGroup, ToolInput, ToolResult, ToolResultStatus,
} from "../src/tooling/types.js";

// Two domains, each with its own map
const planetSchema = z.object({ name: z.string(), moons: z.number(), notes: z.string().nullable() }).strict();
const planetOutputs = { planet: planetSchema, planet_list: z.array(planetSchema) } as const;
const recipeSchema = z.object({ title: z.string(), minutes: z.number() }).strict();
const recipeOutputs = { recipe: recipeSchema } as const;

const sampleOutputs = { ...planetOutputs, ...recipeOutputs } as const;
type Samples = typeof sampleOutputs;
const sampleOutput = outputSelector(sampleOutputs);

type Planet = { name: string; moons: number; notes: string | null };
type Recipe = { title: string; minutes: number };

const searchPlanetsInput = z.object({ query: z.string(), limit: z.number().optional() }).strict();
const listPlanetsInput = z.object({}).strict();
const readRecipeInput = z.object({ id: z.number() }).strict();

const mars: Planet = { name: "Mars", moons: 2, notes: null };
const soup: Recipe = { title: "Soup", minutes: 30 };
const ctx: ToolExecutionContext = { source: "brain" };

const searchPlanets: Tool<typeof searchPlanetsInput, ToolOutput<Samples, "planet_list">, Samples> = {
  name: "search_planets",
  description: "Searches planets.",
  input: searchPlanetsInput,
  output: sampleOutput("planet_list"),
  async execute(parameters, context) {
    expectTypeOf(parameters).toEqualTypeOf<{ query: string; limit?: number }>();
    expectTypeOf(context).toEqualTypeOf<ToolExecutionContext>();
    return [mars];
  },
  present(data) {
    expectTypeOf(data).toEqualTypeOf<Planet[]>();
    return data.map(({ name }) => name);
  },
};

// Same output as searchPlanets, different input, no present
const listPlanets: Tool<typeof listPlanetsInput, ToolOutput<Samples, "planet_list">, Samples> = {
  name: "list_planets",
  description: "Lists planets.",
  input: listPlanetsInput,
  output: searchPlanets.output,
  execute: async () => [],
};

const readRecipe: Tool<typeof readRecipeInput, ToolOutput<Samples, "recipe">, Samples> = {
  name: "read_recipe",
  description: "Reads a recipe.",
  input: readRecipeInput,
  output: sampleOutput("recipe"),
  execute: async ({ id }) => ({ ...soup, minutes: id }),
};

// Each tool is checked above, on its own. The group then keeps the exact type of each one
const sampleGroup = {
  name: "samples",
  description: "Planets and recipes.",
  tools: [searchPlanets, listPlanets, readRecipe],
} as const satisfies ToolGroup<Samples>;

describe("Tool", () => {
  it("has exactly the documented fields", () => {
    expectTypeOf<keyof typeof searchPlanets>()
      .toEqualTypeOf<"name" | "description" | "input" | "output" | "execute" | "present">();
  });

  it("infers the parameters from the input schema", () => {
    expectTypeOf(searchPlanets.execute).parameter(0).toEqualTypeOf<{ query: string; limit?: number }>();
    expectTypeOf(readRecipe.execute).parameter(0).toEqualTypeOf<{ id: number }>();
    // @ts-expect-error query is a string
    void searchPlanets.execute({ query: 1 }, ctx);
    // @ts-expect-error query is required
    void searchPlanets.execute({}, ctx);
    // @ts-expect-error the context is a separate, required argument
    void searchPlanets.execute({ query: "mars" });
  });

  it("infers the result from the output schema", () => {
    expectTypeOf(searchPlanets.execute).returns.resolves.toEqualTypeOf<Planet[]>();
    expectTypeOf(readRecipe.execute).returns.resolves.toEqualTypeOf<Recipe>();

    const wrongData: typeof readRecipe = {
      ...readRecipe,
      // @ts-expect-error a planet is not a recipe
      execute: async () => mars,
    };
    const wrongOutput: typeof readRecipe = {
      ...readRecipe,
      // @ts-expect-error the tool declares another output
      output: sampleOutput("planet"),
    };
    void [wrongData, wrongOutput];
  });

  it("rejects an execute that asks for more than it is given", () => {
    const requiredLimit: typeof searchPlanets = {
      ...searchPlanets,
      // @ts-expect-error limit is optional in the input
      async execute(parameters: { query: string; limit: number }) {
        return [{ ...mars, moons: parameters.limit }];
      },
    };
    const extraField: typeof searchPlanets = {
      ...searchPlanets,
      // @ts-expect-error the input has no page
      execute: async (parameters: { query: string; page: number }) => [{ ...mars, moons: parameters.page }],
    };
    const requiredContext: typeof searchPlanets = {
      ...searchPlanets,
      // @ts-expect-error a call may have no conversation
      execute: async (_parameters, context: ToolExecutionContext & { conversationId: string }) =>
        [{ ...mars, name: context.conversationId }],
    };
    const fewerNeeds: typeof searchPlanets = {
      ...searchPlanets,
      execute: async ({ query }: { query: string }) => [{ ...mars, name: query }],
    };
    void [requiredLimit, extraField, requiredContext, fewerNeeds];
  });

  it("accepts only strict inputs", () => {
    expectTypeOf<typeof searchPlanetsInput>().toExtend<ToolInput>();
    const strippingInput = z.object({ id: z.number() });
    const openInput = strippingInput.passthrough();
    // @ts-expect-error drops unknown fields in silence
    type Stripping = Tool<typeof strippingInput, ToolOutput<Samples, "recipe">, Samples>;
    // @ts-expect-error lets unknown fields through
    type Open = Tool<typeof openInput, ToolOutput<Samples, "recipe">, Samples>;
    // @ts-expect-error a group does not accept it either
    const strippingTool: ToolDefinition<Samples> = { ...readRecipe, input: strippingInput };
    // @ts-expect-error nor this one
    const openTool: ToolDefinition<Samples> = { ...readRecipe, input: openInput };
    void [strippingTool, openTool];
  });

  it("rejects a strict input with a catchall", () => {
    type RecipeTool<Input extends ToolInput> = Tool<Input, ToolOutput<Samples, "recipe">, Samples>;
    const { input: _input, execute: _execute, ...fields } = readRecipe;
    const execute = async () => soup;

    const catchallFirst = z.object({ name: z.string() }).catchall(z.unknown()).strict();
    const catchallLast = z.object({ name: z.string() }).strict().catchall(z.string());
    // @ts-expect-error accepts { name: "Ann", extra: true }
    const first: RecipeTool<typeof catchallFirst> = { ...fields, input: catchallFirst, execute };
    // @ts-expect-error accepts { name: "Ann", extra: "yes" }
    const last: RecipeTool<typeof catchallLast> = { ...fields, input: catchallLast, execute };
    expectTypeOf<RecipeTool<typeof catchallFirst>>().toBeNever();
    expectTypeOf<RecipeTool<typeof catchallLast>>().toBeNever();

    // The inferred parameters do not show these: they have the same fields as the strict input
    const customString = readRecipeInput.catchall(z.custom<string>((value) => typeof value === "string"));
    const customUnknown = readRecipeInput.catchall(z.custom<unknown>());
    expectTypeOf<z.infer<typeof customString>>().toEqualTypeOf<z.infer<typeof readRecipeInput>>();
    // @ts-expect-error accepts { id: 1, extra: "yes" }
    const custom: RecipeTool<typeof customString> = { ...fields, input: customString, execute };
    expectTypeOf<RecipeTool<typeof customString>>().toBeNever();
    expectTypeOf<RecipeTool<typeof customUnknown>>().toBeNever();
    const anything = readRecipeInput.catchall(z.any());
    expectTypeOf<RecipeTool<typeof anything>>().toBeNever();

    // Nor does a strict input beside it help, with the same fields or with others
    // @ts-expect-error accepts { id: 1, extra: "yes" }
    const either: RecipeTool<typeof readRecipeInput | typeof customString> = { ...fields, input: customString, execute };
    expectTypeOf<RecipeTool<typeof readRecipeInput | typeof customString>>().toBeNever();
    expectTypeOf<RecipeTool<typeof readRecipeInput | typeof catchallFirst>>().toBeNever();
    expectTypeOf<RecipeTool<typeof readRecipeInput | typeof listPlanetsInput>>().not.toBeNever();

    // A field may still hold a record, and an input may have no fields
    const recordInput = z.object({ labels: z.record(z.string()), extra: z.record(z.unknown()).optional() }).strict();
    const withRecord: RecipeTool<typeof recordInput> = {
      ...fields,
      input: recordInput,
      execute: async ({ labels }) => {
        expectTypeOf(labels).toEqualTypeOf<Record<string, string>>();
        return soup;
      },
    };
    const emptyInput = z.object({}).strict();
    const withoutFields: RecipeTool<typeof emptyInput> = { ...fields, input: emptyInput, execute };
    const group = { name: "strict", description: "", tools: [withRecord, withoutFields] } as const satisfies ToolGroup<Samples>;
    void group.tools[0].execute({ labels: { course: "starter" } }, ctx);
    void [first, last, custom, either];
  });

  it("keeps name and data together for several outputs", () => {
    type RecipeOrPlanet = Tool<typeof readRecipeInput, ToolOutput<Samples, "recipe" | "planet">, Samples>;
    const recipe: RecipeOrPlanet = readRecipe;
    // @ts-expect-error says recipe, returns a planet
    const wrongData: RecipeOrPlanet = { ...readRecipe, output: sampleOutput("recipe"), execute: async () => mars };
    // @ts-expect-error says recipe, presents a planet
    const wrongView: RecipeOrPlanet = { ...readRecipe, present: (data: Planet) => data.name };
    void [recipe, wrongData, wrongView];
  });

  it("cannot be changed after its declaration", () => {
    // A parameter, because a variable would narrow to the tool assigned to it
    const change = (tool: Tool<typeof readRecipeInput, ToolOutput<Samples, "recipe" | "planet">, Samples>) => {
      // @ts-expect-error would leave the old execute
      tool.output = sampleOutput("planet");
      // @ts-expect-error would leave the old output
      tool.execute = async () => mars;
      // @ts-expect-error would leave the old output
      tool.present = undefined;
      // @ts-expect-error would leave the old execute
      tool.input = readRecipeInput;
    };
    void change;
  });

  it("has an optional present", () => {
    // @ts-expect-error a tool may have none
    listPlanets.present([mars]);
    expectTypeOf(listPlanets.present?.([mars])).toEqualTypeOf<unknown>();

    const wrongView: typeof readRecipe = {
      ...readRecipe,
      // @ts-expect-error present receives a recipe
      present: (data: Planet) => data.name,
    };
    const greedyView: typeof readRecipe = {
      ...readRecipe,
      // @ts-expect-error a recipe has no author
      present: (data: Recipe & { author: string }) => data.author,
    };
    void [wrongView, greedyView];
  });
});

describe("ToolOutput", () => {
  it("pairs a name with its own schema", () => {
    expectTypeOf(sampleOutput("recipe")).toEqualTypeOf<{ readonly type: "recipe"; readonly schema: typeof recipeSchema }>();
    expectTypeOf(searchPlanets.output).toEqualTypeOf(listPlanets.output);
    // @ts-expect-error no such result
    sampleOutput("comet");
    // @ts-expect-error the schema of another name
    const swapped: ToolOutput<Samples, "recipe"> = { type: "recipe", schema: planetSchema };
    // @ts-expect-error nor may a union mix the pairs
    const mixed: ToolOutput<Samples> = { type: "recipe", schema: planetSchema };
    void [swapped, mixed];
  });

  it("keeps the pairs for a name known only at run time", () => {
    const output = sampleOutput("recipe" as "recipe" | "planet");
    expectTypeOf(output).toEqualTypeOf<ToolOutput<Samples, "recipe" | "planet">>();
    if (output.type === "recipe") expectTypeOf(output.schema).toEqualTypeOf<typeof recipeSchema>();
  });

  it("cannot be re-keyed", () => {
    const output: ToolOutput<Samples> = sampleOutput("recipe" as ToolResultType<Samples>);
    // @ts-expect-error would leave the old schema
    output.type = "planet";
    // @ts-expect-error would leave the old type
    output.schema = planetSchema;
  });

  it("takes its names from the map, whether of one domain or of several", () => {
    expectTypeOf<ToolResultType<typeof planetOutputs>>().toEqualTypeOf<"planet" | "planet_list">();
    expectTypeOf<ToolResultType<Samples>>().toEqualTypeOf<"planet" | "planet_list" | "recipe">();
    expectTypeOf(outputSelector(planetOutputs)("planet")).toEqualTypeOf(sampleOutput("planet"));
  });

  it("uses Toro's own map by default", () => {
    expectTypeOf(outputFor("tool_error")).toEqualTypeOf<{ readonly type: "tool_error"; readonly schema: typeof toolErrorSchema }>();
    // @ts-expect-error the made-up results are not in it
    outputFor("recipe");
  });
});

describe("ToolResult", () => {
  it("has exactly the documented fields", () => {
    expectTypeOf<ToolResult<"recipe", Samples>>()
      .toEqualTypeOf<{ readonly status: ToolResultStatus; readonly type: "recipe"; readonly data: Recipe }>();
    expectTypeOf<ToolResultStatus>().toEqualTypeOf<"success" | "pending_confirmation" | "error">();
    expectTypeOf<ToolResult<"tool_error">["data"]>().toEqualTypeOf<{ code: string; message: string }>();
  });

  it("accepts data that fits its type", () => {
    const empty: ToolResult<"planet_list", Samples> = { status: "success", type: "planet_list", data: [] };
    const pending: ToolResult<"recipe", Samples> = { status: "pending_confirmation", type: "recipe", data: soup };
    const failed: ToolResult<"tool_error"> = {
      status: "error", type: "tool_error", data: { code: "not_found", message: "No such planet." },
    };
    void [empty, pending, failed];
  });

  it("rejects everything else", () => {
    // @ts-expect-error not a status
    const status: ToolResult<"recipe", Samples> = { status: "done", type: "recipe", data: soup };
    // @ts-expect-error not the type
    const type: ToolResult<"recipe", Samples> = { status: "success", type: "planet", data: soup };
    // @ts-expect-error not its data
    const data: ToolResult<"recipe", Samples> = { status: "success", type: "recipe", data: mars };
    // @ts-expect-error data is required
    const missing: ToolResult<"recipe", Samples> = { status: "success", type: "recipe" };
    // @ts-expect-error no other fields
    const extra: ToolResult<"recipe", Samples> = { status: "success", type: "recipe", data: soup, error: "" };
    // @ts-expect-error not in the map
    type Unknown = ToolResult<"comet", Samples>;
    void [status, type, data, missing, extra];
  });

  it("keeps type and data together in a union", () => {
    // @ts-expect-error a recipe with the data of a planet
    const mixed: ToolResult<"recipe" | "planet", Samples> = { status: "success", type: "recipe", data: mars };
    // @ts-expect-error the same, among all results
    const any: AnyToolResult<Samples> = { status: "success", type: "recipe", data: mars };
    void [mixed, any];

    const read = (result: AnyToolResult<Samples>) => {
      if (result.type === "recipe") expectTypeOf(result.data).toEqualTypeOf<Recipe>();
      else if (result.type === "planet") expectTypeOf(result.data).toEqualTypeOf<Planet>();
      else expectTypeOf(result.data).toEqualTypeOf<Planet[]>();
    };
    void read;
  });

  it("cannot be re-keyed", () => {
    const change = (result: AnyToolResult<Samples>) => {
      // @ts-expect-error would leave the old data
      result.type = "planet";
      // @ts-expect-error would leave the old type
      result.data = mars;
      // @ts-expect-error would turn a proposal into a success
      result.status = "success";
      // @ts-expect-error a copy with another type has the same problem
      const copy: AnyToolResult<Samples> = { ...result, type: "planet" };
      return copy;
    };
    void change;
  });
});

describe("ToolCall", () => {
  type SearchCall = ToolCall<z.infer<typeof searchPlanetsInput>>;

  it("has exactly the documented fields", () => {
    expectTypeOf<SearchCall>().toEqualTypeOf<{
      readonly action: string;
      readonly parameters: { query: string; limit?: number };
      readonly ctx: ToolExecutionContext;
    }>();
  });

  it("keeps the context out of the parameters", () => {
    const call: SearchCall = { action: "search_planets", parameters: { query: "mars" }, ctx };
    // @ts-expect-error the context is required
    const missing: SearchCall = { action: "search_planets", parameters: { query: "mars" } };
    // @ts-expect-error and is not a parameter
    const inside: SearchCall = { action: "search_planets", parameters: { query: "mars", ctx }, ctx };
    void [call, missing, inside];
  });
});

describe("ToolGroup", () => {
  it("has exactly the documented fields", () => {
    expectTypeOf<ToolGroup<Samples>>().toEqualTypeOf<{
      readonly name: string;
      readonly description: string;
      readonly tools: readonly ToolDefinition<Samples>[];
    }>();
  });

  it("keeps the exact input and output of each tool", () => {
    expectTypeOf(sampleGroup.tools[0]).toEqualTypeOf(searchPlanets);
    expectTypeOf(sampleGroup.tools[2]).toEqualTypeOf(readRecipe);
    void sampleGroup.tools[0].execute({ query: "mars" }, ctx);
    void sampleGroup.tools[2].execute({ id: 1 }, ctx);
    // @ts-expect-error the parameters of another tool
    void sampleGroup.tools[0].execute({ id: 1 }, ctx);
  });

  it("holds tools with different inputs and outputs", () => {
    const group: ToolGroup<Samples> = sampleGroup;
    for (const { output } of group.tools) {
      if (output.type === "recipe") expectTypeOf(output.schema).toEqualTypeOf<typeof recipeSchema>();
    }
  });

  it("does not run a tool whose input is no longer known", () => {
    const group: ToolGroup<Samples> = sampleGroup;
    const tool = group.tools[0];
    expectTypeOf(tool.execute).parameter(0).toBeNever();
    // @ts-expect-error unchecked parameters
    void tool.execute({ bad: true }, ctx);
    // @ts-expect-error not even any
    void tool.execute(JSON.parse("{}"), ctx);
    // @ts-expect-error the data may belong to another tool
    tool.present?.(soup);
  });

  it("cannot be changed after its declaration", () => {
    const group: ToolGroup<Samples> = sampleGroup;
    // @ts-expect-error the list is readonly
    group.tools[0] = readRecipe;
    // @ts-expect-error the list is readonly
    group.tools.push(readRecipe);
    // @ts-expect-error the list is readonly
    group.tools = [];
  });

  it("rejects what is not a tool with a known output", () => {
    const { execute: _execute, ...withoutExecute } = readRecipe;
    // @ts-expect-error cannot run
    const incomplete: ToolDefinition<Samples> = withoutExecute;
    // @ts-expect-error says recipe, returns a planet
    const mismatched: ToolDefinition<Samples> = { ...readRecipe, execute: async () => mars };
    // @ts-expect-error says recipe, presents a planet
    const misread: ToolDefinition<Samples> = { ...readRecipe, present: (data: Planet) => data.name };
    // @ts-expect-error its output is not in this map
    const foreign: ToolDefinition<typeof planetOutputs> = readRecipe;
    void [incomplete, mismatched, misread, foreign];
  });
});
