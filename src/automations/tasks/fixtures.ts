import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskBrowser } from "./browser.js";
import { wordPlanner } from "./planner.js";
import { DEMO_ACCOUNT, SITES, startTaskSites, type SiteBehaviour, type TaskSites } from "./sites.js";
import { normalize } from "./text.js";
import type { Dependencies, Mail, Procedure, Provider, ReviewInput, Reviewer } from "./types.js";

export const DEMO_PROVIDERS: Provider[] = [
  { id: "viaggi-demo", name: "FlixBus demo", kinds: ["travel"], origin: SITES.travel, verified: true, account: DEMO_ACCOUNT },
  { id: "assistenza-demo", name: "Luce Demo", kinds: ["support"], origin: SITES.support, verified: true, account: DEMO_ACCOUNT },
  { id: "fatture-demo", name: "Fatture Demo", kinds: ["invoice"], origin: SITES.invoicing, verified: true, account: DEMO_ACCOUNT },
];
export const providerDirectory = (providers: Provider[]): Dependencies["providers"] => ({
  async find(kind, name) {
    return providers.filter((provider) => provider.kinds.includes(kind) && (name === null || normalize(provider.name).includes(normalize(name))));
  },
});

/** A saved invoice workflow: labels and input names, never a customer or an amount. */
export const DEMO_INVOICE_PROCEDURE: Procedure = {
  id: "fatture-demo", version: 1,
  paths: {
    invoice_form: [{ action: "click", role: "link", name: "Nuova fattura" }],
    invoices: [{ action: "click", role: "link", name: "Documenti emessi" }],
    invoice_preview: [
      { action: "select", role: "combobox", name: "Cliente", input: "customer" },
      { action: "fill", role: "textbox", name: "Descrizione", input: "description" },
      { action: "fill", role: "textbox", name: "Compenso", input: "fee" },
      { action: "click", role: "button", name: "Anteprima" },
    ],
    transmit: [{ action: "click", role: "button", name: "Trasmetti fattura" }],
  },
};

/** The next February that is at least a month away, so the demo never books in the past. */
function demoMail(now: number): Mail[] {
  const today = new Date(now);
  const year = today.getUTCFullYear() + (today.getUTCMonth() === 0 && today.getUTCDate() < 15 ? 0 : 1);
  const confirmation = (id: string, day: string, subject: string, text: string): Mail =>
    ({ id, from: "prenotazioni@ostello.test", subject, receivedAt: `${today.getUTCFullYear() - 1}-12-${day}T09:00:00.000Z`, text });
  return [
    confirmation("mail_demo_1", "01", "Prenotazione confermata", `Numero prenotazione: OST-4821\nCittà: Amsterdam\nCheck-in: 19 febbraio ${year}\nCheck-out: 22 febbraio ${year}`),
    confirmation("mail_demo_2", "02", "Prenotazione confermata", `Numero prenotazione: OST-4700\nCittà: Amsterdam\nCheck-in: 5 marzo ${year}\nCheck-out: 7 marzo ${year}`),
    confirmation("mail_demo_3", "03", "Prenotazione annullata", "Numero prenotazione: OST-4700\nStato: annullata"),
  ];
}

/** A plain comparison in place of a model. */
export const plainReviewer: Reviewer = {
  async review({ checkpoint, confirmed, proposed }: ReviewInput) {
    if (confirmed.customer !== proposed.customer) {
      return { outcome: checkpoint === "understood" ? "stop" : "ask_owner", note: "Il destinatario non coincide." };
    }
    if (confirmed.amountBasis === "total" && confirmed.amountCents !== proposed.totalCents) return { outcome: "ask_owner", note: "Il totale non coincide." };
    return { outcome: "continue" };
  },
};

function synthetic(now: () => number): Omit<Dependencies, "browser"> {
  return {
    now,
    mail: { async search(topic) { return topic === "lodging" ? demoMail(now()) : []; } },
    providers: providerDirectory(DEMO_PROVIDERS),
    billing: {
      async customers(hint) {
        const customers = [
          { ref: "cus_rudy", names: ["Rudy", "Rudy Esempio"], legalName: "Rudy Esempio", taxId: "DEMO00000000001R", verified: true },
          { ref: "cus_anna", names: ["Anna"], legalName: "Anna Demo", taxId: "DEMO00000000002A", verified: true },
        ];
        return customers.filter(({ names }) => names.some((name) => normalize(name) === normalize(hint)));
      },
      async settings() { return { version: "demo-1", issuer: "Studio Toro Demo", reviewed: true, charges: [] }; },
      async history() { return []; },
    },
    profile: { passenger: "Passeggero Demo" },
    documents: { async read() { return null; } },
    procedures: { async find(kind) { return kind === "invoice" ? DEMO_INVOICE_PROCEDURE : null; } },
    planner: wordPlanner, reviewer: plainReviewer, checkpoints: { required: ["understood", "preview"], progressAfter: 0 },
    session: () => {},
  };
}

export interface TaskFixtures {
  dependencies: Partial<Dependencies>;
  /** The running demo sites, to inspect them or change how they behave */
  sites: TaskSites;
  close(): Promise<void>;
}
/**
 * Real isolated Chromium and the synthetic travel, support and invoicing sites. `root` holds the browser profiles:
 * pass the daemon's own profile root, so that one lock covers workflows and tasks.
 */
export async function createTaskFixtures(root: string, behaviour: Partial<SiteBehaviour> = {}): Promise<TaskFixtures> {
  const sites = await startTaskSites(behaviour);
  return {
    sites, close: () => sites.close(),
    dependencies: { ...synthetic(Date.now), browser: createTaskBrowser(root, { local: sites.local }) },
  };
}

/** Synthetic versions of whatever was not injected. Sites and a temporary profile appear only with the first browser. */
export function fixtureDependencies(given: Partial<Dependencies>): { dependencies: Dependencies; close(): Promise<void> } {
  let own: Promise<{ fixtures: TaskFixtures; root: string }> | undefined;
  const start = async () => {
    const root = await mkdtemp(join(tmpdir(), "toro-tasks-"));
    return { root, fixtures: await createTaskFixtures(root) };
  };
  const defined = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) as Partial<Dependencies>;
  return {
    dependencies: {
      ...synthetic(given.now ?? Date.now),
      browser: async (provider, signal) => (await (own ??= start())).fixtures.dependencies.browser!(provider, signal),
      ...defined,
    },
    async close() {
      const started = await own?.catch(() => undefined);
      await started?.fixtures.close();
      if (started) await rm(started.root, { recursive: true, force: true });
    },
  };
}
