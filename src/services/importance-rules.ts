import type { ToroDatabase } from "../db/client.js";

const SETTING_KEY = "importance_rules";

/** Used until Edoardo writes his own rule (/rules or "cambia le regole: ..."). */
export const DEFAULT_IMPORTANCE_RULES = [
  "Avvisami solo per quello che richiede me:",
  "- qualcuno mi tagga o risponde a un mio messaggio con qualcosa a cui devo rispondere;",
  "- un contatto VIP mi scrive su WhatsApp;",
  "- qualcuno mi chiede direttamente se posso fare qualcosa, mi fa una domanda diretta o propone di vederci;",
  "- scadenze, appuntamenti, consegne o impegni che mi riguardano: proponi un promemoria con la data.",
  "Non è importante: chiacchiere, saluti, meme, link e notizie senza domande, discussioni che non mi coinvolgono.",
].join("\n");

/**
 * Edoardo's general rule of what is important to him. Every AI check (fast alerts, Smart
 * Triage windows, chat context updates) reads it, so one sentence changes all of them.
 */
export class ImportanceRulesStore {
  constructor(private readonly database: ToroDatabase) {}

  get(): string {
    return this.database.getSetting(SETTING_KEY)?.trim() || DEFAULT_IMPORTANCE_RULES;
  }

  isCustom(): boolean {
    return Boolean(this.database.getSetting(SETTING_KEY)?.trim());
  }

  set(rules: string): string {
    const clean = rules.trim();
    if (!clean) throw new Error("The rule is empty");
    if (clean.length > 4000) throw new Error("The rule is too long (max 4000 characters)");
    this.database.setSetting(SETTING_KEY, clean);
    return clean;
  }

  /** Back to DEFAULT_IMPORTANCE_RULES. */
  reset(): string {
    this.database.setSetting(SETTING_KEY, "");
    return DEFAULT_IMPORTANCE_RULES;
  }

  /** The block every AI prompt gets. */
  promptBlock(): string {
    return [
      "Edoardo's own rule of what is important to him (follow it; it wins over the generic hints below):",
      '"""',
      this.get(),
      '"""',
    ].join("\n");
  }
}
