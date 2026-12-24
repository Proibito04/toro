import { describe, expect, it } from "vitest";
import { parseQuickReminder } from "../src/services/reminder-time.js";
import { advanceRecurrence } from "../src/services/reminder.service.js";

// Thursday 17 Dec 2026, 14:20 local time
const NOW = new Date(2026, 11, 17, 14, 20);
const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min).toISOString();

describe("quick-add parser (no AI)", () => {
  const cases: Array<[string, string, string | null, string?]> = [
    ["comprare latte", "comprare latte", null],
    ["Chiamare Rossi domani alle 15", "Chiamare Rossi", at(2026, 12, 18, 15)],
    ["Call Rossi tomorrow at 3pm", "Call Rossi", at(2026, 12, 18, 15)],
    ["dentista venerdì 10:30", "dentista", at(2026, 12, 18, 10, 30)],
    ["dentista ven 10:30", "dentista", at(2026, 12, 18, 10, 30)],
    ["riunione lunedì", "riunione", at(2026, 12, 21, 9)],
    ["pagare bolletta entro il 20/12", "pagare bolletta", at(2026, 12, 20, 9)],
    ["rinnovare passaporto 12 gennaio", "rinnovare passaporto", at(2027, 1, 12, 9)],
    ["renew passport jan 12", "renew passport", at(2027, 1, 12, 9)],
    ["buttare la pasta tra 10 minuti", "buttare la pasta", new Date(NOW.getTime() + 10 * 60_000).toISOString()],
    ["richiamare tra 2 ore", "richiamare", new Date(NOW.getTime() + 120 * 60_000).toISOString()],
    ["portare fuori il cane stasera", "portare fuori il cane", at(2026, 12, 17, 20)],
    ["domani sera cena da mamma", "cena da mamma", at(2026, 12, 18, 20)],
    ["fare la spesa oggi", "fare la spesa", at(2026, 12, 17, 18)],
    ["call the bank at 9", "call the bank", at(2026, 12, 18, 9)],
    ["standup alle 16:45", "standup", at(2026, 12, 17, 16, 45)],
    ["pulire casa nel weekend", "pulire casa", at(2026, 12, 19, 10)],
    ["preparare slide la settimana prossima", "preparare slide", at(2026, 12, 21, 9)],
    // 14:20 now: noon already passed, so tomorrow
    ["pranzo a mezzogiorno", "pranzo", at(2026, 12, 18, 12)],
    ["set 2 alarms", "set 2 alarms", null],
    ["comprare 3 mele", "comprare 3 mele", null],
    ["mar dei caraibi", "mar dei caraibi", null],
  ];

  for (const [input, title, dueAt] of cases) {
    it(`"${input}"`, () => {
      const r = parseQuickReminder(input, NOW);
      expect({ title: r.title, dueAt: r.dueAt }).toEqual({ title, dueAt });
    });
  }

  it("reads categories and a repetition", () => {
    expect(parseQuickReminder("vitamine ogni giorno alle 8 #salute #Urgente #SALUTE", NOW)).toEqual({
      title: "vitamine",
      dueAt: at(2026, 12, 18, 8),
      recurrence: "daily",
      categories: ["Salute", "Urgente"],
    });
    expect(parseQuickReminder("palestra ogni lunedì alle 19", NOW)).toMatchObject({
      title: "palestra",
      dueAt: at(2026, 12, 21, 19),
      recurrence: "weekly",
    });
    // A repetition needs a date to repeat from
    expect(parseQuickReminder("idee regali ogni mese", NOW).recurrence).toBe("none");
  });

  it("keeps the text when it is only a date", () => {
    expect(parseQuickReminder("domani", NOW)).toMatchObject({ title: "domani", dueAt: at(2026, 12, 18, 9) });
  });
  it("drops a leading 'ricordami di' / 'remind me to'", () => {
    const it1 = parseQuickReminder("ricordami di chiamare la banca domani alle 10", NOW);
    expect(it1.title).toBe("chiamare la banca");
    expect(it1.dueAt).toBe(at(2026, 12, 18, 10));
    expect(parseQuickReminder("remind me to buy milk", NOW).title).toBe("buy milk");
    expect(parseQuickReminder("todo: rinnovare dominio", NOW).title).toBe("rinnovare dominio");
  });

  it("never lands in the next month when the day does not exist", () => {
    const november = new Date(2026, 10, 10, 12, 0);
    expect(parseQuickReminder("affitto il 31", november).dueAt).toBe(at(2026, 12, 31, 9));
    expect(parseQuickReminder("affitto il 31", new Date(2027, 0, 31, 12, 0)).dueAt).toBe(at(2027, 1, 31, 18));
    expect(parseQuickReminder("affitto il 30", new Date(2027, 0, 31, 12, 0)).dueAt).toBe(at(2027, 3, 30, 9));
    expect(parseQuickReminder("dichiarazione 31/04", november).dueAt).toBe(at(2027, 4, 30, 9));
    expect(parseQuickReminder("tagliando 29 febbraio", november).dueAt).toBe(at(2027, 2, 28, 9));
    expect(parseQuickReminder("tagliando 29/02/2028", november).dueAt).toBe(at(2028, 2, 29, 9));
  });

  it("repeats every month without skipping the short ones", () => {
    const next = (from: string, after: string) => advanceRecurrence(from, "monthly", Date.parse(after));
    expect(next(at(2027, 1, 31, 9), at(2027, 1, 31, 10))).toBe(at(2027, 2, 28, 9));
    expect(next(at(2027, 1, 31, 9), at(2027, 3, 5, 10))).toBe(at(2027, 3, 31, 9));
    expect(next(at(2026, 12, 15, 9), at(2026, 12, 15, 10))).toBe(at(2027, 1, 15, 9));
  });
});
