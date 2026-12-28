# Tool types and contracts

[Architecture](../../architecture.md) / [Tool layout](layout.md) / Types

Choose the owner of a type by asking who needs to understand it.

| Who uses it? | Where it belongs | Examples |
| --- | --- | --- |
| Every tool domain | `src/tooling/types.ts` | `Tool`, `ToolGroup`, `ToolCall`, `ToolResult`, `ToolExecutionContext` |
| An action or its callers | `src/contracts/<resource>.ts` or `src/contracts/<domain>/` | `EmailSummary`, `SearchEmailsInput`, the schema for a list of email summaries |
| One tool implementation | Private to its `*.tool.ts` file | Factory dependencies, local helper types |

Keep the shared file limited to the vocabulary of the tool system. Even if only one tool uses an input or output today, its callers depend on that shape. Define it in the domain contract.

## Email example

```text
src/
├── contracts/email/
│   ├── email.ts                    Full email schema and Email
│   ├── email-summary.ts            Summary schema and EmailSummary
│   ├── list-emails.ts              Filters for listing messages
│   ├── search-emails.ts            Query and filters for searching messages
│   ├── read-email.ts               Identifier for reading one message
│   └── outputs.ts                  Named output schemas for this domain
└── tools/email/
    ├── list-emails.tool.ts
    ├── search-emails.tool.ts
    └── read-email.tool.ts
```

The [existing email tools](../../../src/tools/email.tools.ts) illustrate the split. Listing and searching have different inputs but both return summaries. Reading one email also returns its body. A change to the shared summary belongs in `email-summary.ts`. A new search filter belongs in `search-emails.ts`.

Define each Zod schema once. When a named TypeScript type is useful, export it beside its schema using `z.infer`. Derive related shapes with Zod's `pick` or `omit` when they share the same fields. Keep action inputs strict.

```ts
// src/contracts/email/email-summary.ts
export const emailSummarySchema = emailSchema.omit({ textBody: true });
export type EmailSummary = z.infer<typeof emailSummarySchema>;
```

```ts
// src/contracts/email/outputs.ts
export const emailOutputs = {
  email: emailSchema,
  email_summary_list: z.array(emailSummarySchema),
} as const;
```

Both list and search use `email_summary_list`. The [output map](tool-result.md#output-registry) derives the available result types from the domain maps. A tool can reuse another tool's result shape without importing its implementation.

## Private types

Keep a tool's dependencies beside its factory. For example, the search tool only needs the search method of the email service.

```ts
// src/tools/email/search-emails.tool.ts
type Dependencies = {
  emailService: Pick<EmailService, "searchEmails">;
};
```

Keep this type local. If several tools later need the same dependency, share it within that domain. Domain contracts import only Zod and other contracts, so they remain independent of services, tools and the registry.
