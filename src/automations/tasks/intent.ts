import type { Fact, TaskKind, Value } from "./types.js";
import { amounts, cents, dates, line, normalize } from "./text.js";

/**
 * Reads the owner's own words. It is deterministic, so accepting a request needs no model. Whatever it cannot read
 * is asked later. An email or a page never comes through here.
 */
export interface Intent { kind: TaskKind; facts: Fact[] }

const NAME = String.raw`\p{Lu}[\p{L}'’-]*(?:[ ]\p{Lu}[\p{L}'’-]*)*`;
/** What may come before the request itself */
const LEAD_IN = String.raw`^(?:(?:ciao|hey|hi|hello|toro|please|per favore|per piacere|puoi|potresti|can you|could you|would you|i(?:'d| would) like to|i (?:want|need) to|vorrei|voglio)[\s,!.:]+)*`;
/** Between the verb and what it acts on: articles, amounts, "new" or "draft", never another noun or a person */
const WITH = String.raw`an?|one|two|new|draft|un[oa]?|due|nuov[oa]|bozza di|(?:€\s?)?\d[\d.,]*\s?(?:€|euros?|eur)?`;
/** An existing one, as in "open the ticket", is not a new request for support. */
const DEFINITE = "the|my|il|lo|la|i|gli|le|";
const request = (verbs: string, object: string, articles = DEFINITE) =>
  new RegExp(String.raw`${LEAD_IN}(?:${verbs})\s+(?:mi\s+|me\s+)?(?:(?:${articles}${WITH})\s+)*(?:${object})(?![\p{L}\p{N}])`, "iu");

/**
 * The verb must act on the ticket, the case or the invoice. "Write to Marco that the invoice is ready" and "Send Luca
 * the train times" belong to the ordinary assistant. What is missed here can be said again, a hijacked message cannot.
 */
const BUY = request(String.raw`buy|book|get|compra(?:re|rmi|mi)?|acquista(?:re|rmi|mi)?|prenota(?:re|rmi|mi)?|prendi(?:mi)?|prendere|vorrei|voglio|mi serv(?:e|ono)|i need`,
  String.raw`(?:[\p{L}\d]+\s+){0,2}tickets?|bigliett[oi]|bus|autobus|pullman|coach|treno|train|volo|flight|viaggio|trip`);
const TRAVEL = /\b(?:bus|autobus|pullman|coach|treno|train|flixbus|volo|flight|viaggio|trip)\b/i;
/** A concert has tickets too. Keep the capital-letter check case sensitive. */
const TICKET_TO = /\b(?:[Tt]ickets? to|[Bb]igliett[oi] (?:per|ad?)) \p{Lu}/u;
const SUPPORT = request(String.raw`open|apri(?:re|rmi|mi)?|submit|file|crea(?:re|rmi|mi)?|create|make|prepare|prepara(?:re|rmi|mi)?|draft|send|invia(?:re)?|manda(?:re)?|scrivi|scrivere|write|fai|fare`,
  String.raw`(?:support |customer |assistance )*(?:ticket|complaint)|(?:support|assistance) (?:request|case)|segnalazione|reclamo|richiesta di (?:assistenza|supporto)`, "");
const INVOICE = request(String.raw`prepare|draft|create|make|issue|write|prepara(?:re|rmi|mi)?|crea(?:re|rmi|mi)?|fai|fammi|fare|emetti|emettere|scrivi|compila`,
  String.raw`invoice|fattura`);

function kindOf(text: string): TaskKind | null {
  if (SUPPORT.test(text)) return "support";
  if (BUY.test(text) && (TRAVEL.test(text) || TICKET_TO.test(text))) return "travel";
  return INVOICE.test(text) ? "invoice" : null;
}

/** `keyword` is matched in any case. The name must start with a capital letter, as places and people do. */
function named(text: string, keywords: string): string | undefined {
  const match = new RegExp(String.raw`(?:^|[\s,(])(?:${keywords})\s+(${NAME})`, "u").exec(text);
  return match ? line(match[1], 60) : undefined;
}

export const fromCity = (text: string) => named(text, "[Ff]rom|[Dd]a|[Ll]eaving from|[Pp]arto da|[Pp]artenza da|[Pp]artendo da");
/** In English "a" is an article: "a FlixBus ticket" names no place. */
const at = (text: string, keywords: string) =>
  named(text, keywords) ?? (/\b(?:un|una|il|lo|la|le|per|di|del|della|apri\w*|vorrei|voglio)\b/i.test(text) ? named(text, "[Aa]d?") : undefined);
const toCity = (text: string) => at(text, "[Tt]o|[Pp]er|[Vv]erso");

/** Null when the text says neither. */
export function returnTrip(text: string): boolean | null {
  if (/\b(?:solo andata|one[- ]way|senza ritorno|no return|niente ritorno)\b/i.test(text)) return false;
  if (/\b(?:andata e ritorno|round[- ]trip|return(?: trip| ticket)?|(?:anche )?(?:il |al )?ritorno)\b/i.test(text)) {
    return !/\b(?:no|non|without|don't|not)\b[^,.;]*\b(?:ritorno|return)\b/i.test(text);
  }
  return null;
}

/** What the amount of an invoice means. Null when unclear, because Toro never decides it. */
export function amountBasis(text: string): "total" | "fee" | null {
  const fee = /\b(?:prima (?:di|degli|delle|dei)\b|before (?:any |additional )?|compenso|imponibile|netto|net\b|fee\b|escluso|esclusa|excluding|plus )/i.test(text);
  const total = /\b(?:totale|total|finale|tutto incluso|all[- ]in|lordo|gross|incluso|inclusa|including)\b/i.test(text);
  return fee === total ? null : fee ? "fee" : "total";
}

const BASIS_WORDS = /[,;.]?\s*(?:(?:e|and|è|is|it'?s|sono|the|il|la|come|as)\s+)*(?:€?\s?\d[\d.,]*\s?€?\s*)?(?:(?:è|is|as|the|il|a|un)\s+)*(?:final |totale finale|totale|total|finale|compenso|imponibile|netto|lordo|gross|net|fee)\b.*$/i;

function invoice(text: string): Record<string, Value | undefined> {
  const found = amounts(text);
  const contact = at(text, "[Ff]or|[Pp]er|[Tt]o");
  const quoted = /["“«]([^"”»]{3,200})["”»]/.exec(text)?.[1];
  const after = contact && new RegExp(String.raw`${contact.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")}\s*,?\s+(?:for|per)\s+(.+)$`, "u").exec(text)?.[1];
  const description = quoted ?? after?.replace(BASIS_WORDS, "").replace(/[\s,.;]+$/, "");
  return {
    contact,
    amountCents: found.length === 1 ? found[0] : undefined,
    amountBasis: amountBasis(text) ?? undefined,
    description: description && description.length >= 3 ? line(description) : undefined,
  };
}

function travel(text: string): Record<string, Value | undefined> {
  const [first, second] = dates(text);
  return {
    destination: toCity(text),
    origin: fromCity(text),
    returnTrip: returnTrip(text) ?? undefined,
    outboundDate: first,
    returnDate: second,
    carrier: (/\b(\p{Lu}[\p{L}\d]+) (?:ticket|bus|train)\b/u.exec(text) ??
      /\bbiglietto (?:(?:del|di|con|della) )?(\p{Lu}[\p{L}\d]+)/u.exec(text))?.[1],
    // Only what the request names may be read
    mailAllowed: /\b(?:e-?mail|mail|posta|inbox)\b/i.test(text),
  };
}

function support(text: string): Record<string, Value | undefined> {
  const issue = /\b(?:about|regarding|because of|riguardo (?:a|alla|al|allo|ai|alle)?|su(?:l|lla|llo|i|lle)?|per(?: la| il| lo| le| i)?|relativ[oa] a(?:l|lla|llo)?|perch[eé])\s+(?:the |una |un |la |il |lo )?([^.!?]{4,300})/iu.exec(text)?.[1];
  return {
    issue: issue && line(issue.replace(/\s*(?:sul|nel|on the|al) portale?.*$/i, "")),
    provider: at(text, "[Cc]on|[Dd]i|[Ww]ith|[Tt]o"),
    invoiceNumber: invoiceNumber(text),
  };
}

export const invoiceNumber = (text: string) => /\b([A-Z]{1,4}[-/]?\d[\w/-]{1,30})\b/.exec(text)?.[1];

export function parseIntent(input: string): Intent | null {
  const text = input.normalize("NFC").trim();
  if (text.length < 8 || text.length > 2000) return null;
  const kind = kindOf(text);
  if (!kind) return null;
  const found = kind === "travel" ? travel(text) : kind === "support" ? support(text) : invoice(text);
  const facts = Object.entries(found).flatMap(([name, value]): Fact[] =>
    value === undefined ? [] : [{ name, value, source: "request", evidence: null }]);
  return { kind, facts };
}

/** A short chat reply, read only for the fields that Toro asked about. */
export function parseReply(text: string, asked: { name: string; type: string; options?: { id: string; label: string }[] }[]): Record<string, Value> {
  const values: Record<string, Value> = {};
  let rest = line(text, 2000);
  for (const field of asked) {
    if (field.name === "returnTrip") {
      const answer = returnTrip(rest) ?? (/(?:^|[\s,.;])(?:s[iì]|yes|certo|ok)(?=$|[\s,.;!])/i.test(rest) ? true
        : /(?:^|[\s,.;])no(?=$|[\s,.;!])/i.test(rest) ? false : null);
      if (answer !== null) values.returnTrip = answer;
    } else if (field.name === "origin" || field.name === "destination") {
      const city = (field.name === "origin" ? fromCity(rest) : toCity(rest)) ??
        new RegExp(String.raw`(?:^|[,.;]\s*)(?!(?:S[iì]|No|Yes|Solo|Anche|Andata|One|Ok)\b)(${NAME})`, "u").exec(rest)?.[1];
      if (city) values[field.name] = line(city, 60);
    } else if (field.name === "outboundDate" || field.name === "returnDate") {
      const found = dates(rest);
      const date = field.name === "returnDate" && asked.some(({ name }) => name === "outboundDate") ? found[1] : found[0];
      if (date) values[field.name] = date;
    } else if (field.name === "amountBasis") {
      const basis = amountBasis(rest);
      if (basis) values.amountBasis = basis;
      rest = rest.replace(BASIS_WORDS, "");
    } else if (field.name === "amountCents") {
      const amount = amounts(rest)[0] ?? cents(rest);
      if (amount) values.amountCents = amount;
    } else if (field.type === "choice") {
      const matching = field.options?.filter(({ label }) => normalize(rest).includes(normalize(label))) ?? [];
      if (matching.length === 1) values[field.name] = matching[0].id;
    }
  }
  // Free text belongs to one field only when nothing else could have asked for it
  const open = asked.filter(({ name, type }) => type === "text" && !(name in values) &&
    !["origin", "destination", "outboundDate", "returnDate", "amountCents"].includes(name));
  const remaining = rest.replace(/^[\s,.;:]+|[\s,.;:]+$/g, "");
  if (open.length === 1 && remaining.length >= 2) values[open[0].name] = remaining;
  return values;
}
