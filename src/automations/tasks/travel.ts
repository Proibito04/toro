import type { Outcome } from "../contracts.js";
import { checkAccount } from "./form.js";
import { digest, type Effect, type EffectDraft } from "./ledger.js";
import { look, reach } from "./navigate.js";
import { choose } from "./providers.js";
import { review, type TaskRun } from "./run.js";
import { addDays, amounts, dates, euros, line, normalize, showDate, showRange, toPlace } from "./text.js";
import { Stop, TaskChanged, type Field, type Mail, type Page, type Provider, type Row, type TaskBrowser, type Value } from "./types.js";

const OFFER_TTL_MS = 15 * 60_000;
const MAX_OFFERS = 8;
/** Looks for a ticket that the site has not issued yet, before the owner is told */
const TICKET_CHECKS = 3;

type Stay = { reference: string; city: string; checkIn: string; checkOut: string };
interface Leg { id: "outbound" | "return"; from: string; to: string; date: string }
type Offer = {
  id: string; leg: string; from: string; to: string; departure: string; arrival: string; arrivalDate: string;
  transfers: string; baggage: string; conditions: string; cents: number;
};

const labelled = (text: string, names: string) =>
  new RegExp(String.raw`^\s*(?:${names})\s*[:：]\s*(.+)$`, "imu").exec(text)?.[1];

/** Labelled lines only. A sentence in an email, whatever it asks for, is not read. */
export function readStay(mail: Mail): Partial<Stay> & { reference: string; cancelled: boolean } | null {
  const reference = line(labelled(mail.text, "prenotazione|numero prenotazione|codice prenotazione|booking|booking number|reference|riferimento") ?? "", 40);
  if (!/^[\w-]{4,40}$/.test(reference)) return null;
  const city = labelled(mail.text, "città|city|località|location|destinazione");
  const [checkIn] = dates(labelled(mail.text, "check-in|arrivo|arrival") ?? "");
  const [checkOut] = dates(labelled(mail.text, "check-out|partenza|departure") ?? "");
  return {
    reference, city: city && line(city, 60), checkIn, checkOut,
    cancelled: /\b(?:annullat\w+|cancellat\w+|cancell?ed|cancellation)\b/i.test(`${mail.subject}\n${labelled(mail.text, "stato|status") ?? ""}`),
  };
}

async function findStays(t: TaskRun): Promise<Map<string, Stay & { mail: string }>> {
  await t.step("reading_mail");
  const mails = (await t.deps.mail.search("lodging", t.ctx.signal)).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  t.alive();
  const stays = new Map<string, Partial<Stay> & { reference: string; mail: string }>();
  for (const mail of mails) {
    const found = readStay(mail);
    if (!found) continue;
    const { cancelled, ...stay } = found;
    if (cancelled) stays.delete(stay.reference);
    // An amendment repeats only what has changed
    else stays.set(stay.reference, {
      ...stays.get(stay.reference), ...Object.fromEntries(Object.entries(stay).filter(([, value]) => value)), reference: stay.reference, mail: mail.id,
    });
  }
  const today = new Date(t.deps.now()).toISOString().slice(0, 10);
  const wanted = normalize(t.fact<string>("destination") ?? "");
  return new Map([...stays].filter((entry): entry is [string, Stay & { mail: string }] => {
    const { city, checkIn, checkOut } = entry[1];
    return !!city && !!checkIn && !!checkOut && checkIn < checkOut && checkOut >= today && (!wanted || normalize(city) === wanted);
  }));
}

/** Fills in the dates from the hotel booking, never the departure city or a return nobody asked for. */
async function useStay(t: TaskRun): Promise<Stay | null> {
  if (!t.fact("mailAllowed") || t.fact("stay")) return t.fact<Stay>("stay") ?? null;
  const stays = await findStays(t);
  t.event("reading_mail", "verified");
  const chosen = t.fact<string>("stayRef");
  const stay = stays.size === 1 ? [...stays.values()][0] : chosen ? stays.get(chosen) : undefined;
  if (!stay) {
    if (!stays.size) return null;
    return t.choose("Ho trovato più soggiorni validi. A quale si riferisce il viaggio?", "stayRef", [...stays.values()].map((option) => ({
      id: option.reference, label: `${option.city}, ${showRange(option.checkIn, option.checkOut)}`,
    })));
  }
  const { mail, ...value } = stay;
  t.put("stay", value, "mail", mail);
  if (!t.fact("destination")) t.put("destination", value.city, "mail", mail);
  if (!t.fact("outboundDate")) t.put("outboundDate", value.checkIn, "mail", mail);
  if (!t.fact("returnDate")) t.put("returnDate", value.checkOut, "mail", mail);
  return value;
}

/** One question for everything that is still missing. */
function askMissing(t: TaskRun, stay: Stay | null): void {
  const has = (name: string) => t.fact(name) !== undefined;
  const passenger = t.fact<string>("passenger") ?? t.deps.profile.passenger;
  const back = t.fact<string>("returnDate");
  const missing: [boolean, Field, string][] = [
    [!has("destination"), { name: "destination", label: "Destinazione", type: "text" }, "Dove vuoi andare?"],
    [!has("outboundDate"), { name: "outboundDate", label: "Data di andata", type: "text" }, "In che giorno vuoi partire?"],
    [!has("origin"), { name: "origin", label: "Città di partenza", type: "text" }, "Da dove parti?"],
    [!has("returnTrip"), { name: "returnTrip", label: "Anche il ritorno", type: "boolean" },
      back ? `Vuoi anche il ritorno il ${showDate(back)}?` : "Vuoi anche il ritorno?"],
    [t.fact("returnTrip") === true && !back, { name: "returnDate", label: "Data di ritorno", type: "text" }, "In che giorno vuoi tornare?"],
    [!passenger, { name: "passenger", label: "Passeggero", type: "text" }, "Chi viaggia?"],
  ];
  const open = missing.filter(([needed]) => needed);
  if (!open.length) {
    if (!has("passenger")) t.put("passenger", passenger!, "profile");
    return;
  }
  const found = stay ? `Ho trovato la prenotazione ${toPlace(stay.city)} per il ${showRange(stay.checkIn, stay.checkOut)}. ` : "";
  t.ask({
    kind: "details", question: found + open.map(([, , question]) => question).join(" "),
    fields: open.map(([, field]) => field), actions: ["answer"],
  });
}

function legsOf(t: TaskRun): Leg[] {
  const [from, to, date] = ["origin", "destination", "outboundDate"].map((name) => t.fact<string>(name)!);
  const legs: Leg[] = [{ id: "outbound", from, to, date }];
  if (t.fact("returnTrip")) legs.push({ id: "return", from: to, to: from, date: t.fact<string>("returnDate")! });
  if (legs[1] && legs[1].date < date) throw review("dates_inconsistent");
  return legs;
}

// ---- Reading journeys ----

const TIME = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b(?!\s?€)/g;
const NOT_SHOWN = "non indicato dal sito";

/** A row is an offer only when it shows exactly two times, one price and one control. */
export function readOffers(page: Page, leg: Leg): (Offer & { control: string })[] {
  const offers = page.rows.flatMap((row) => {
    const times = [...row.text.matchAll(TIME)].map((match) => `${match[1].padStart(2, "0")}:${match[2]}`);
    const price = [...new Set(amounts(row.text))];
    if (times.length !== 2 || price.length !== 1 || row.controls.length !== 1) return [];
    const [from, to] = stations(row.lines);
    if (!from || !to || !normalize(from).includes(normalize(leg.from)) || !normalize(to).includes(normalize(leg.to))) return [];
    const find = (pattern: RegExp) => row.lines.flatMap((text) => text.split(" · ")).find((text) => pattern.test(text));
    const later = /\+\s?1\b|giorno dopo|next day/i.test(row.text);
    const offer = {
      leg: leg.id, from, to, departure: times[0], arrival: times[1], arrivalDate: addDays(leg.date, later || times[1] < times[0] ? 1 : 0),
      transfers: find(/\b(?:cambi|cambio|changes?|transfers?|dirett\w|direct)\b/i) ?? NOT_SHOWN,
      baggage: find(/bagagl|luggage|baggage/i) ?? NOT_SHOWN,
      conditions: find(/rimbors|refund|modific|flex/i) ?? NOT_SHOWN,
      cents: price[0],
    };
    return [{ ...offer, id: digest([leg.id, leg.date, from, to, times]).slice(0, 12), control: row.controls[0] }];
  });
  // Two rows that cannot be told apart are not a choice
  return offers.filter(({ id }) => offers.filter((other) => other.id === id).length === 1);
}

function stations(lines: string[]): [string, string] | [] {
  for (const text of lines) {
    const pair = /^\s*(.+?)\s*(?:→|⟶|➝|->|–>)\s*(.+?)\s*$/.exec(text);
    if (pair) return [line(pair[1].replace(TIME, ""), 60), line(pair[2].replace(TIME, ""), 60)];
  }
  const named = lines.flatMap((text) => {
    const match = /^\s*(?:[01]?\d|2[0-3])[:.][0-5]\d\s+(\p{L}.*?)(?:\s*\(?\+\s?1\)?)?\s*$/u.exec(text);
    return match ? [line(match[1], 60)] : [];
  });
  return named.length === 2 ? [named[0], named[1]] : [];
}

const searchFor = (leg: Leg) => ({ from: leg.from, to: leg.to, date: leg.date });
const openOffers = async (t: TaskRun, browser: TaskBrowser, provider: Provider, leg: Leg) => reach(t, browser, {
  provider, objective: "offers", inputs: searchFor(leg), procedure: await t.deps.procedures.find("travel", provider),
  done: (page) => readOffers(page, leg).length > 0 || nothingFound(page),
});
const nothingFound = (page: Page) =>
  /\b(?:nessun (?:viaggio|risultato)|nessuna corsa|no (?:trips|journeys|results))\b/i.test(page.text);

// ---- Existing bookings ----

interface Order { reference: string; lines: string[]; state: "paid" | "awaiting" | "cancelled" | "unknown"; cents: number | null; controls: string[] }

/** Whole tokens only: TK-2026-0042 is not TK-2026, and a longer code that does not fit is no reference at all. */
const REFERENCE = /(?<![\p{L}\p{N}/_-])[A-Z]{2,5}-(?:[A-Z0-9]{1,10}-){0,3}\d{3,10}(?![\p{L}\p{N}/_]|-[\p{L}\p{N}])/gu;
const referencesIn = (text: string) => [...new Set(text.match(REFERENCE) ?? [])];
/** Whether a page lists records at all, even ones that cannot be told apart. */
export const listsRecords = (page: Page) => page.rows.some(({ text }) => referencesIn(text).length > 0);
/**
 * The site's own reference for each row. A subject may quote another document: what the request itself mentions never
 * counts, and of several others only one that has a cell of its own does. Any other row is not evidence and has null.
 */
export function records(page: Page, quoted: string[] = []): (Row & { reference: string | null })[] {
  const mentioned = referencesIn(quoted.join("\n"));
  return page.rows.map((row) => {
    const found = referencesIn(row.text).filter((reference) => !mentioned.includes(reference));
    const alone = found.filter((reference) => row.lines.some((text) => text.trim() === reference));
    const [reference = null] = found.length === 1 ? found : alone.length === 1 ? alone : [];
    return { ...row, reference };
  });
}
export const rowsWithReference = (page: Page, quoted?: string[]) =>
  records(page, quoted).filter((row): row is Row & { reference: string } => row.reference !== null);
function readOrders(page: Page): Order[] {
  return rowsWithReference(page).map(({ reference, text, lines, controls }) => {
    const state = lines.some((field) => /^(?:annullat[ao]|cancell?ed)$/i.test(field)) ? "cancelled"
      : lines.some((field) => /^(?:in attesa di pagamento|da pagare|non pagat[ao]|awaiting payment|unpaid|pending)$/i.test(field)) ? "awaiting"
        : lines.some((field) => /^(?:pagat[ao]|paid)$/i.test(field)) ? "paid" : "unknown";
    const price = [...new Set(amounts(text))];
    return { reference, lines, state, cents: price.length === 1 ? price[0] : null, controls };
  });
}
const isList = (page: Page) => /\b(?:prenotazioni|viaggi|bigliett\w+|ordini|bookings|trips|orders)\b/i.test(page.heading) &&
  (listsRecords(page) || /\b(?:nessun\w*|non hai|no bookings|no trips|no orders|you have no)\b/i.test(page.text));

function covers({ lines }: Order, leg: Leg, passenger: string): boolean {
  const cells = lines.map(normalize);
  return cells.includes(normalize(passenger)) && lines.some((field) => dates(field).includes(leg.date)) &&
    ["→", "to", "->"].some((via) => cells.includes(normalize([leg.from, via, leg.to].join(" "))));
}
async function orders(t: TaskRun, browser: TaskBrowser, provider: Provider): Promise<{ page: Page; list: Order[] }> {
  const procedure = await t.deps.procedures.find("travel", provider);
  const page = await reach(t, browser, { provider, objective: "bookings", procedure, done: isList });
  checkAccount(page, provider);
  return { page, list: readOrders(page) };
}

/** A ticket bought elsewhere shows up only in the mail, which the request must have allowed. */
async function ticketInMail(t: TaskRun, leg: Leg): Promise<string | null> {
  if (!t.fact("mailAllowed")) return null;
  const mails = await t.deps.mail.search("ticket", t.ctx.signal);
  t.alive();
  const found = mails.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).flatMap((mail) => {
    const reference = labelled(mail.text, "riferimento|biglietto|reference|ticket|booking")?.trim();
    const from = labelled(mail.text, "da|from"), to = labelled(mail.text, "a|to");
    const [date] = dates(labelled(mail.text, "data|date") ?? "");
    return reference && from && to && date ? [{
      reference: line(reference, 40), cancelled: /annullat|cancell/i.test(mail.subject),
      same: normalize(from).includes(normalize(leg.from)) && normalize(to).includes(normalize(leg.to)) && date === leg.date,
    }] : [];
  });
  const last = found.filter(({ same }) => same).at(-1);
  return last && !last.cancelled ? last.reference : null;
}

// ---- Booking ----

const business = (origin: string, leg: Leg, passenger: string) =>
  digest(["travel", origin, normalize(leg.from), normalize(leg.to), leg.date, normalize(passenger)]);

type Result = { leg: string; status: string; reference: string; from: string; to: string; date: string; [key: string]: Value };
const resultOf = (leg: Leg, status: string, reference: string, more: Record<string, Value> = {}): Result =>
  ({ leg: leg.id, status, reference, from: leg.from, to: leg.to, date: leg.date, ...more });

/** The offer's own page: the price with every fee, for this journey on this day. */
function readTrip(page: Page, leg: Leg, offer: Offer) {
  const pairs = Object.entries(page.details);
  const totals = pairs.filter(([label]) => /^(?:totale|total)\b/i.test(label)).flatMap(([, value]) => amounts(value));
  if (new Set(totals).size !== 1) throw review("price_not_shown");
  const times = [...page.text.matchAll(TIME)].map((match) => `${match[1].padStart(2, "0")}:${match[2]}`);
  if (!dates(page.text).includes(leg.date) || !times.includes(offer.departure) || !times.includes(offer.arrival)) throw review("offer_not_verified");
  const extra = (pattern: RegExp) => pairs.find(([label]) => pattern.test(label))?.[1];
  return {
    total: totals[0],
    lines: pairs.filter(([label, value]) => !/^(?:totale|total)\b/i.test(label) && amounts(value).length === 1)
      .map(([label, value]) => ({ voce: line(label, 60), importo: euros(amounts(value)[0]) })),
    conditions: line(extra(/condizioni|conditions|rimbors|refund/i) ?? offer.conditions),
    baggage: line(extra(/bagagl|baggage|luggage/i) ?? offer.baggage),
    transfers: line(extra(/cambi|changes|transfers/i) ?? offer.transfers),
  };
}

async function reserve(t: TaskRun, provider: Provider, leg: Leg): Promise<Effect> {
  const passenger = t.fact<string>("passenger")!;
  const previous = t.latest("booking", leg.id);
  const known = t.elsewhere(business(provider.origin, leg, passenger))?.reference ?? await ticketInMail(t, leg);
  if (known) {
    t.put(`_existing.${leg.id}`, known, "derived");
    throw new TaskChanged("The journey is already booked");
  }
  const browser = await t.open(provider);
  const { list } = await orders(t, browser, provider);
  // Again, right before committing: the owner may have bought it in the meantime
  const existing = list.find((order) => order.state !== "cancelled" && covers(order, leg, passenger));
  if (existing) {
    t.put(`_existing.${leg.id}`, existing.reference, "portal");
    throw new TaskChanged("The journey is already booked");
  }
  const results = await openOffers(t, browser, provider, leg);
  const offer = readOffers(results, leg).find(({ id }) => id === t.fact(`offer.${leg.id}`));
  if (!offer) {
    t.drop(`offer.${leg.id}`);
    return pick(t, results, leg, "L'offerta scelta non è più disponibile. ");
  }
  await browser.click(offer.control);
  const page = await look(t, browser);
  checkAccount(page, provider);
  const trip = readTrip(page, leg, offer);
  const field = page.controls.filter(({ role, name }) => role === "textbox" && /passegg|passenger|nome|name|viaggiatore|traveller/i.test(name));
  if (field.length !== 1) throw review("passenger_field_not_found");
  // Anything else the site insists on is a decision that nobody has taken
  if (page.controls.some(({ required, ref }) => required && ref !== field[0].ref)) throw review("unexpected_required_field");

  const draft: EffectDraft = {
    kind: "booking", scope: leg.id, origin: provider.origin, account: provider.account,
    payload: {
      venditore: provider.name, tratta: leg.id === "outbound" ? "andata" : "ritorno",
      da: offer.from, a: offer.to, partenza: `${leg.date} ${offer.departure}`, arrivo: `${offer.arrivalDate} ${offer.arrival}`,
      orari: "locali", passeggero: passenger, cambi: trip.transfers, bagaglio: trip.baggage, condizioni: trip.conditions,
      voci: trip.lines, totaleCents: trip.total, totale: euros(trip.total), valuta: "EUR",
    },
    business: business(provider.origin, leg, passenger), ttlMs: OFFER_TTL_MS,
  };
  const before = previous?.payload.totaleCents;
  const changed = typeof before === "number" && before !== trip.total && previous?.state !== "rejected"
    ? `Il prezzo è cambiato da ${euros(before)} a ${euros(trip.total)}. ` : "";
  t.event("offer_checked", "verified");
  const baseline = list.map(({ reference }) => reference);
  return t.submit(browser, page, draft, baseline, `${changed}Confermi questa prenotazione? Il pagamento lo farai tu sul sito.`, {
    prepare: async () => {
      await browser.sealed(async () => {
        await browser.fill(field[0].ref, passenger);
        if (await browser.value(field[0].ref) !== passenger) throw review("form_not_verified");
      });
      if (browser.refused().length) throw review("unapproved_change_blocked");
    },
  });
}

const describeOffer = (offer: Offer, leg: Leg) => {
  const nights = offer.arrivalDate > leg.date ? ` del ${showDate(offer.arrivalDate)}` : "";
  return `${offer.departure} ${offer.from} → ${offer.arrival}${nights} ${offer.to}, ${euros(offer.cents)}`;
};
function pick(t: TaskRun, page: Page, leg: Leg, note = ""): never {
  const offers = readOffers(page, leg).sort((a, b) => a.cents - b.cents).slice(0, MAX_OFFERS);
  if (!offers.length) {
    return t.ask({
      kind: "details", question: `${note}Non ci sono viaggi da ${leg.from} ${toPlace(leg.to)} il ${showDate(leg.date)}. Vuoi provare un'altra data?`,
      fields: [{ name: leg.id === "outbound" ? "outboundDate" : "returnDate", label: "Data", type: "text" }], actions: ["answer", "reject"],
    });
  }
  const deadline = t.fact<Stay>("stay")?.checkIn;
  return t.choose(`${note}Scegli il viaggio di ${leg.id === "outbound" ? "andata" : "ritorno"} da ${leg.from} ${toPlace(leg.to)} del ${showDate(leg.date)}.`,
    `offer.${leg.id}`, offers.map((offer) => ({
      id: offer.id, label: describeOffer(offer, leg),
      details: {
        cambi: offer.transfers, bagaglio: offer.baggage, condizioni: offer.conditions, prezzo: euros(offer.cents),
        ...(leg.id === "outbound" && deadline && offer.arrivalDate > deadline && { attenzione: "Arrivi dopo il giorno del check-in" }),
      },
    })));
}

async function pay(t: TaskRun, provider: Provider, leg: Leg, booking: Effect): Promise<{ order: Order; page: Page }> {
  const browser = await t.open(provider);
  const { page, list } = await orders(t, browser, provider);
  const order = list.find(({ reference }) => reference === booking.reference);
  if (!order || order.state === "unknown") throw new Stop({ status: "transient", result: "order_not_shown" });
  if (!covers(order, leg, t.fact<string>("passenger")!)) throw review("order_mismatch");
  if (order.state === "cancelled") throw review("order_cancelled");
  let payment = t.latest("payment", leg.id);
  const approved = booking.payload.totaleCents as number;
  const account = provider.account;
  const draftFor = (total: number): EffectDraft => ({
    kind: "payment", scope: leg.id, origin: provider.origin, account,
    payload: { venditore: provider.name, ordine: order.reference, totaleCents: total, totale: euros(total), valuta: "EUR" },
    business: digest(["payment", provider.origin, order.reference]), ttlMs: OFFER_TTL_MS,
  });
  if (order.state === "paid") {
    if (order.cents === null || order.cents !== (payment?.payload.totaleCents ?? approved)) throw review("order_mismatch");
    if (payment?.state === "claimed") t.ledger.settle(payment, "verified", order.reference);
    // Paid without the handoff, for example on the owner's phone
    else if (payment?.state !== "verified") t.ledger.settle(t.ledger.entrust(t.ctx, t.revision, draftFor(order.cents)), "verified", order.reference);
    t.event("payment", "verified", "owner");
    return { order, page };
  }
  if (payment?.state === "verified") throw review("order_mismatch");
  if (t.fact("_declined")) {
    if (payment?.state === "claimed") t.ledger.settle(payment, "void");
    t.finish({ tratte: [...finished(t, leg), resultOf(leg, "non pagato", order.reference)] });
    throw new Stop({ status: "rejected", result: "payment_declined" });
  }
  // Only a link to the checkout. The final payment control belongs to the owner.
  const checkout = page.controls.filter(({ ref, role, name }) => role === "link" && order.controls.includes(ref) &&
    /^(?:completa l['’]acquisto|vai al pagamento|complete payment|go to checkout|checkout)$/i.test(name));
  if (checkout.length !== 1) throw review("checkout_not_found");
  await browser.click(checkout[0].ref);
  const shown = await look(t, browser);
  checkAccount(shown, provider);
  const totals = new Set(Object.entries(shown.details).filter(([label]) => /^(?:totale|total)\b/i.test(label)).flatMap(([, value]) => amounts(value)));
  const references = Object.entries(shown.details).filter(([label]) => /^(?:ordine|order|reference|riferimento)$/i.test(label));
  if (totals.size !== 1 || references.length !== 1 || references[0][1] !== order.reference) throw review("checkout_not_verified");
  const [total] = totals;
  const draft = draftFor(total);
  if (payment?.state === "claimed" && !t.ledger.matches(payment, draft)) {
    // The order is still unpaid, so the earlier handoff had no effect
    t.ledger.settle(payment, "void");
    payment = undefined;
  }
  if (payment?.state !== "claimed") {
    if (total === approved) payment = t.ledger.entrust(t.ctx, t.revision, draft);
    else {
      const effect = t.authorize(draft, `Il sito ora chiede ${euros(total)} invece dei ${euros(approved)} che hai confermato. Vuoi continuare con il nuovo totale?`);
      payment = t.ledger.claim(t.ctx, t.revision, effect, draft, []);
    }
  }
  await t.hand(browser);
  return t.ask({
    kind: "payment", effect: { ...payment, payload: draft.payload },
    question: `Il posto è riservato con il riferimento ${order.reference}. Apri la pagina e paga tu ${euros(total)}. Toro non può premere il pulsante di pagamento.`,
    actions: ["returned", "reject"],
  });
}

async function ticket(t: TaskRun, leg: Leg, browser: TaskBrowser, { order, page }: { order: Order; page: Page }): Promise<Result> {
  await t.step("ticket_download");
  const links = order.controls.filter((ref) => {
    const control = page.controls.find((entry) => entry.ref === ref);
    return control?.role === "link" && /bigliett|ticket|pdf/i.test(control.name);
  });
  const bytes = links.length === 1 ? await browser.document(links[0]) : null;
  t.alive();
  const total: Record<string, Value> = order.cents === null ? {} : { totale: euros(order.cents) };
  if (bytes) {
    const id = t.ledger.saveDocument(t.id, `biglietto-${order.reference}.pdf`, bytes);
    t.event("ticket_download", "verified");
    return resultOf(leg, "verificato", order.reference, { documento: id, ...total });
  }
  const checks = t.ledger.checked(t.latest("payment", leg.id)!);
  t.finish({ tratte: [...finished(t, leg), resultOf(leg, "pagato, biglietto non ancora disponibile", order.reference, total)] });
  throw new Stop(checks < TICKET_CHECKS ? { status: "transient", result: "ticket_pending" } : { status: "review", result: "ticket_missing" });
}

const finished = (t: TaskRun, except: Leg): Result[] =>
  ((t.ledger.get(t.id).outcome?.tratte ?? []) as Result[]).filter((result) => result.leg !== except.id);

export async function travel(t: TaskRun): Promise<Outcome> {
  const stay = await useStay(t);
  askMissing(t, stay);
  const legs = legsOf(t);
  const passenger = t.fact<string>("passenger")!;
  const provider = await choose(t, t.fact<string>("carrier") ?? null);
  const started = (leg: Leg) => ["claimed", "verified", "uncertain"].includes(t.latest("booking", leg.id)?.state ?? "");

  // Before shopping: what the owner already has. An order of this run is not a duplicate of itself.
  for (const leg of legs) {
    if (started(leg) || t.fact(`_existing.${leg.id}`) || t.fact(`offer.${leg.id}`)) continue;
    const known = t.elsewhere(business(provider.origin, leg, passenger))?.reference ?? await ticketInMail(t, leg);
    const { list } = known ? { list: [] } : await orders(t, await t.open(provider), provider);
    const reference = known ?? list.find((order) => order.state !== "cancelled" && covers(order, leg, passenger))?.reference;
    if (reference) t.put(`_existing.${leg.id}`, reference, "portal");
  }
  t.event("duplicates_checked", "verified");
  const open = legs.filter((leg) => !t.fact(`_existing.${leg.id}`));
  // Both journeys are chosen before the first one is bought
  for (const leg of open) {
    if (started(leg) || t.fact(`offer.${leg.id}`)) continue;
    pick(t, await openOffers(t, await t.open(provider), provider, leg), leg);
  }

  for (const leg of legs) {
    const existing = t.fact<string>(`_existing.${leg.id}`);
    let result: Result;
    if (existing) result = resultOf(leg, "già presente", existing);
    else {
      let booking = started(leg) ? t.latest("booking", leg.id)! : await reserve(t, provider, leg);
      const { baseline, payload } = booking;
      booking = await t.settle(booking, async () => {
        const { list } = await orders(t, await t.open(provider), provider);
        const mine = list.filter((order) => !baseline.includes(order.reference) && covers(order, leg, passenger) &&
          order.cents === payload.totaleCents && ["paid", "awaiting"].includes(order.state));
        if (mine.length > 1) throw review("history_ambiguous");
        return mine.length === 1 ? mine[0] : null;
      });
      const paid = await pay(t, provider, leg, booking);
      result = await ticket(t, leg, await t.open(provider), paid);
    }
    t.finish({ tratte: [...finished(t, leg), result] });
  }
  return { status: "succeeded", result: open.length ? "tickets_verified" : "existing_match" };
}
