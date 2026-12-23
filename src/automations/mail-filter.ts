import { z } from "zod";
import { emailAddresses, isVipAddress } from "../services/email-headers.js";
import type { FetchedImapMessage } from "../services/email.service.js";

/** Which new emails start an automation with a `mail` trigger. */

const FIELDS = ["from", "to", "cc", "subject", "body"] as const;
const OPS = ["is", "is_not", "contains", "not_contains", "starts_with", "ends_with"] as const;
type Field = (typeof FIELDS)[number];
type Op = (typeof OPS)[number];

const isAddressField = (field: Field) => field === "from" || field === "to" || field === "cc";

const condition = z.object({
  field: z.enum(FIELDS),
  op: z.enum(OPS),
  value: z.string().trim().min(1).max(200),
}).strict().refine(
  // Anything else would be saved and then never match
  ({ field, op, value }) => !isAddressField(field) || (op !== "is" && op !== "is_not") || /^[^\s@<>,;"]*@[^\s@<>,;"]+$/.test(value),
  { message: "Use a full address or @domain with is and is_not", path: ["value"] },
);

const MAX_ITEMS = 20;
const group = <T extends z.ZodTypeAny>(item: T) => [
  z.object({ and: z.array(item).min(1).max(MAX_ITEMS) }).strict(),
  z.object({ or: z.array(item).min(1).max(MAX_ITEMS) }).strict(),
] as const;

/** One condition, or a group whose items may be groups themselves. Two levels can express any combination. */
export const mailFilter = z.union([condition, ...group(z.union([condition, ...group(condition)]))]);

export type MailCondition = z.infer<typeof condition>;
export type MailFilter = z.infer<typeof mailFilter>;

type FilteredMail = Pick<FetchedImapMessage, "fromAddr" | "toAddrs" | "ccAddrs" | "subject" | "textBody">;

const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Addresses only, never display names: anyone can write any name. */
function valuesOf(mail: FilteredMail, field: Field): string[] {
  switch (field) {
    case "from": return emailAddresses(mail.fromAddr);
    case "to": return emailAddresses(mail.toAddrs);
    case "cc": return emailAddresses(mail.ccAddrs);
    case "subject": return [plain(mail.subject)];
    case "body": return [plain(mail.textBody)];
  }
}

function matchesCondition(mail: FilteredMail, { field, op, value }: MailCondition): boolean {
  const wanted = plain(value);
  const some = (test: (actual: string) => boolean) => valuesOf(mail, field).some(test);
  const equal = (actual: string) => isAddressField(field) ? isVipAddress(actual, [wanted]) : actual === wanted;
  switch (op) {
    case "is": return some(equal);
    case "is_not": return !some(equal);
    case "contains": return some((actual) => actual.includes(wanted));
    case "not_contains": return !some((actual) => actual.includes(wanted));
    case "starts_with": return some((actual) => actual.startsWith(wanted));
    case "ends_with": return some((actual) => actual.endsWith(wanted));
  }
}

/** Without a filter every email matches. */
export function matchesMail(mail: FilteredMail, filter: MailFilter | undefined): boolean {
  if (!filter) return true;
  if ("and" in filter) return filter.and.every((item) => matchesMail(mail, item));
  if ("or" in filter) return filter.or.some((item) => matchesMail(mail, item));
  return matchesCondition(mail, filter);
}

const OP_LABEL: Record<Op, string> = {
  is: "is", is_not: "is not", contains: "contains", not_contains: "does not contain",
  starts_with: "starts with", ends_with: "ends with",
};

/** `from is "a@b.c" AND (subject contains "x" OR subject contains "y")`, for the owner's review. */
export function describeMailFilter(filter: MailFilter, nested = false): string {
  if ("field" in filter) return `${filter.field} ${OP_LABEL[filter.op]} "${filter.value}"`;
  const [items, word] = "and" in filter ? [filter.and, " AND "] : [filter.or, " OR "];
  const text = items.map((item) => describeMailFilter(item, true)).join(word);
  return nested && items.length > 1 ? `(${text})` : text;
}

/** The fields a filter looks at, without the addresses and words it looks for. */
export function mailFilterFields(filter: MailFilter | undefined): string[] {
  if (!filter) return [];
  if ("field" in filter) return [filter.field];
  return [...new Set(("and" in filter ? filter.and : filter.or).flatMap(mailFilterFields))];
}
