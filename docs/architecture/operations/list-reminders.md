# `list_reminders`

[Architecture](../../architecture.md) / [Operations](../../architecture.md#operations) / `list_reminders`

This read operation returns one page of [reminders](../data-models/reminders.md). Its [tool definition](../tools/layout.md#file-conventions) belongs in `src/tools/reminders/list-reminders.tool.ts` and shares the operation's input contract.

## Proposed input

| Parameter | Meaning |
| --- | --- |
| `where` | Filter by reminder fields and categories. Combine conditions with `AND`, `OR` and `NOT`. |
| `orderBy` | Sort by one or more fields in ascending or descending order. |
| `offset` | Skip this many matching reminders after sorting. |
| `limit` | Return at most this many reminders. |

The `open` filter matches both `pending` and `notified` reminders. The `text` filter searches titles, notes and category labels.

## Sorting and pagination

SQLite filters and sorts the matching reminders before applying `offset` and `limit`. Use `id` as the final sort key so reminders with the same due time keep a consistent order across pages.

Each reminder occupies one place in the result, even if several of its categories match. For example, “Return the library books” has both the `Books` and `Errands` labels. A search for `Books` or `Errands` with a limit of two leaves room for a second reminder.

## Result

The operation returns an ordered array of reminders. The tool executor wraps it in a [`ToolResult`](../tools/tool-result.md#outcomes) of type `reminder_list`. An empty page is a successful result with `data: []`.
