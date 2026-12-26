# Tool

A `Tool` defines one action Toro can perform. The [`reminders` group](tool-group.md) contains a single definition of `list_reminders`. Every request to list reminders uses that definition with a new [`ToolCall`](tool-call.md).

```ts
export interface Tool<Input extends z.AnyZodObject, Output extends ToolOutput> {
  name: string;
  description: string;

  input: Input;
  output: Output;

  execute(
    parameters: z.infer<Input>,
    ctx: ToolExecutionContext
  ): Promise<z.infer<Output["schema"]>>;
  present?(data: z.infer<Output["schema"]>): unknown;
}
```

| Field | Meaning |
| --- | --- |
| `name` | Unique public identifier matched by `ToolCall.action`, such as `list_reminders`. |
| `description` | Tells the model when to use the tool and what it returns. |
| `input` | The Zod schema that validates `ToolCall.parameters`. |
| `output` | A reusable contract pairing a registered result type with its Zod schema. |
| `execute` | Receives validated parameters and the context supplied by Toro. Returns the full data for this call. |
| `present` | Optional function that selects or summarizes the fields the model needs. It leaves the original data intact. |

Before calling `execute`, Toro checks the caller's permissions and validates the parameters against `input`. The executor validates the returned data against `output.schema` and uses `output.type` to label the [`ToolResult`](tool-result.md). The model adapter can then call `present` without changing the validated data.

## Output contract

The [output registry](tool-result.md#output-registry) supplies both fields of `Tool.output`. Each valid pair comes from one registry entry, so a tool cannot declare `reminder_list` with an email schema.

```ts
export type ToolOutput = {
  [K in ToolResultType]: { type: K; schema: (typeof outputSchemas)[K] };
}[ToolResultType];

export function outputFor<K extends ToolResultType>(type: K) {
  return { type, schema: outputSchemas[type] } as const;
}
```

The generated `list_reminders` tool uses [`listRemindersInput`](../../../src/contracts/reminder.ts) from the [reminder list operation](../../../src/operations/reminders.ts) as its `input`. Its `output` is `outputFor("reminder_list")`. Even when the result is empty, the executor returns `type: "reminder_list"` and `data: []`.

## Current implementation

Today [`toTools`](../../../src/tools/operations.adapter.ts) exposes the input contract as `schema` and applies `present` inside `execute`. The [registered definition](../../../src/tools/define.ts) also carries channel-specific options such as `brainOnly` and `hideFromBrain`. Preserve these restrictions when separating execution from presentation.
