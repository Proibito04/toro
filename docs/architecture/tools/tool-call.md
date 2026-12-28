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
| `action` | The exact public name of the tool. Both calls resolve to `list_reminders` in the [native registry](tool-registry.md). |
| `parameters` | The executor checks these values against `Tool.input`. The first call uses `{ "where": { "open": true } }` and the second uses `{ "where": { "status": ["done"] } }`. |
| `ctx` | The trusted execution context, including the request source and any active project. Toro supplies it independently of the model's arguments. |

[`execute(call)`](tool-registry.md#from-discovery-to-execution) checks access in the current context. Knowing a tool's name from another conversation grants no access to it here.
