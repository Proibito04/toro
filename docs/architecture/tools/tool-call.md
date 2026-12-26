# ToolCall

A `ToolCall` represents one invocation of a [`Tool`](tool.md). Asking for open reminders and then completed reminders produces two calls to `list_reminders` in the [`reminders` group](tool-group.md). Each call produces its own [`ToolResult`](tool-result.md).

```ts
export interface ToolCall<TParameters> {
  action: string;
  parameters: TParameters;
  ctx: ToolExecutionContext;
}
```

| Field | Meaning |
| --- | --- |
| `action` | Matches `Tool.name`. Both calls use `list_reminders`. |
| `parameters` | The values Toro checks against `Tool.input`. The first call uses `{ "status": "open" }` and the second uses `{ "status": "done" }`. |
| `ctx` | The trusted execution context, including the request source and any active project. Toro supplies it independently of the model's arguments. |
