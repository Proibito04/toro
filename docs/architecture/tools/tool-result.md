# ToolResult

A `ToolResult` is the structured outcome of one [`ToolCall`](tool-call.md). Its `status` describes what happened. Its `type` identifies the schema for `data`.

```ts
export const toolResultStatus = z.enum([
  "success",
  "pending_confirmation",
  "error",
]);

export type ToolResultStatus = z.infer<typeof toolResultStatus>;
export type ToolResultType = keyof typeof outputSchemas;

export interface ToolResult<T extends ToolResultType> {
  status: ToolResultStatus;
  type: T;
  data: z.infer<(typeof outputSchemas)[T]>;
}
```

| Field | Meaning |
| --- | --- |
| `status` | One of the values accepted by `toolResultStatus`. Check it before starting a dependent step. |
| `type` | A key in `outputSchemas`, such as `reminder_list` or `ticket_dates`. Clients can use this key to choose a renderer. |
| `data` | The JSON-serializable value validated by the corresponding schema. For `ToolResult<"reminder_list">`, TypeScript infers an array of reminders. |

## Output registry

Each domain exports a map of stable result names to Zod schemas. Keep the map with the resource's contracts, or in `src/contracts/<domain>/outputs.ts` for a [split domain](types.md#email-example). For example, reminders can reuse the same schema for a single reminder and for every item in a list.

```ts
export const reminderOutputs = {
  reminder: reminderSchema,
  reminder_list: z.array(reminderSchema),
} as const;
```

`src/tooling/outputs.ts` combines the available maps. Each key belongs to one domain. Tools that produce the same result share the same key. The following example illustrates several domains together. Include a domain only once its contracts exist.

```ts
export const outputSchemas = {
  ...reminderOutputs,
  ...emailOutputs,
  ...ticketOutputs,
  ...messageOutputs,
  tool_error: toolErrorSchema,
} as const;
```

The keys define `ToolResultType` automatically. Only the execution statuses need a separate enum. When reading an external result, validate `status` with `toolResultStatus`, check that `type` is an own key of `outputSchemas` and validate `data` against that schema.

For code that handles several result types, use a union that keeps each key paired with its payload. Checking `result.type` then narrows `result.data` to the matching type.

```ts
export type AnyToolResult = {
  [K in ToolResultType]: ToolResult<K>;
}[ToolResultType];
```

## Outcomes

| Status | Example type | How to handle the data |
| --- | --- | --- |
| `success` | `reminder_list` | Use the validated output. An empty list is a successful result. |
| `pending_confirmation` | `message_proposal` | Show the owner the `preview` and keep the `actionId` for review. Wait for confirmation and a delivery receipt before reporting a message as sent. |
| `error` | `tool_error` | Return a stable `code` and a safe `message`. Stop any step that requires the missing output. |

The executor validates the returned data against [`Tool.output.schema`](tool.md) and sets `type` from `Tool.output.type`. If Toro has queued a proposal for this call, the executor sets `status` to `pending_confirmation`. Only the owner can approve it. If execution or validation fails, the executor returns a `tool_error` with safe error details.

## One result, two views

Suppose a tool extracts travel dates from a ticket. The executor keeps the full result for this run.

```json
{
  "status": "success",
  "type": "ticket_dates",
  "data": {
    "departure": "2027-01-15",
    "returnDate": "2027-01-22",
    "bookingCode": "ABC123",
    "sourceFileId": "file_123",
    "page": 2
  }
}
```

To draft a message, the model only needs the dates. The model adapter calls `present(result.data)` and sends this view to the model.

```json
{
  "status": "success",
  "type": "ticket_dates",
  "data": {
    "departure": "2027-01-15",
    "returnDate": "2027-01-22"
  }
}
```

The model's view can omit required fields. Keep the validated `ToolResult` intact for downstream steps. An authorized step can still use `sourceFileId` and `page` to open the ticket. Telegram, web and Android can each render `ticket_dates` in their own format.

If a tool omits `present`, the model adapter may pass through data already safe for the model. A failed projection must never expose the full payload as a fallback.
