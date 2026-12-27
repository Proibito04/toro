# Reminders

[Architecture](../../architecture.md) / [Data models](../../architecture.md#data-models) / Reminders

In this proposed model, a reminder is a one-time task with an optional deadline and zero or more category labels. Completing it closes the task without scheduling another one. Snoozing or reopening it keeps the same `id`.

## Reminder fields

Only `dueAt`, `sourceLabel`, `notifiedAt` and `completedAt` can be `null`.

| Field | Meaning |
| --- | --- |
| `id` | Stable local identifier. Editing the title or due date keeps the same ID. |
| `title` | Short description of the task. It must be non-empty after trimming whitespace. |
| `notes` | Additional details, such as where to return a book. An empty string means there are no notes. |
| `dueAt` | When the task is due. A value of `null` means the task has no deadline and triggers no scheduled notification. |
| `status` | Current state. A new task starts as `pending`. It can become `notified`, `done` or `cancelled`. |
| `categories` | A list of distinct labels, such as `["Books", "Errands"]`. An uncategorized reminder has an empty list (`[]`). |
| `source` | Origin of the task. Use `me` for the owner, `app` for the phone's task app and `toro` for a suggestion from Toro. Other sources are `whatsapp`, `telegram`, `email`, `api` and `mcp`. |
| `sourceLabel` | Optional display text captured at creation, such as `Email · City Library`. Use `null` when no label is available. |
| `notifiedAt` | When Toro marked the reminder as notified. It starts as `null` and resets to `null` when the owner snoozes the reminder. |
| `completedAt` | When the owner completed the task. It starts as `null` and returns to `null` when the task reopens. |
| `createdAt` | When Toro first saved the reminder locally. This timestamp stays fixed. |
| `updatedAt` | When Toro last changed the reminder, including its status or categories. Initially equal to `createdAt`. |

### Open and closed reminders

A reminder is open while its status is `pending` or `notified`. The states `done` and `cancelled` close the task.

For example, “Return the library books” is due at 4 pm (`dueAt`). Toro marks it as notified at 4:02 pm (`notifiedAt`). It stays open until the owner completes it at 5 pm (`completedAt`). The deadline remains 4 pm.

## SQLite storage

The model uses two tables in Toro's shared SQLite database. Neither table depends on projects, goals, contacts, conversations or messages.

### `reminders`

Each row stores one reminder, with `id` as its primary key. Every field except `categories` maps to a column in this table.

SQLite stores all five timestamps (`dueAt`, `notifiedAt`, `completedAt`, `createdAt` and `updatedAt`) as `INTEGER` values in milliseconds since the Unix epoch (`1970-01-01T00:00:00Z`).

### `reminder_categories`

Each row assigns one label to one reminder. A reminder with no rows has an empty `categories` list.

| Field | Meaning |
| --- | --- |
| `reminderId` | Foreign key to `reminders.id`. Several rows can refer to the same reminder. |
| `category` | A non-empty label such as `Books` or `Errands`. A matching project name never creates a project link. |

The primary key `(reminderId, category)` prevents duplicate assignments. An index on `(category, reminderId)` supports lookup by label.
