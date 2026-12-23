import { digest, type EffectDraft } from "./ledger.js";
import { optionFor } from "./navigate.js";
import { review, type TaskRun } from "./run.js";
import { normalize } from "./text.js";
import { Stop } from "./types.js";
import type { Control, Field, Page, Permit, Provider, TaskBrowser, Value } from "./types.js";

const DRAFT_TTL_MS = 60 * 60_000;
/** Enough for an autosave after every field */
const DRAFT_REQUESTS = 40;

export const slug = (label: string) => `form.${normalize(label).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 50)}`;
export const fieldFor = (control: Control): Field => control.role === "combobox"
  ? { name: slug(control.name), label: control.name, type: "choice", options: (control.options ?? []).map((label) => ({ id: label, label })) }
  : { name: slug(control.name), label: control.name, type: "text" };

export interface Entry { control: Control; value: string; files?: { name: string; bytes: Buffer }[] }

/** Refuses a site that shows another customer, or none. A sign-in alone proves neither. */
export function checkAccount(page: Page, provider: Provider): void {
  const shown = Object.entries(page.details).filter(([label]) => /^(?:conto|account|cliente|codice cliente|customer(?: id| number)?)$/i.test(label));
  if (shown.length !== 1) throw review("account_not_shown");
  if (shown[0][1].trim() !== provider.account) throw review("account_mismatch");
}

/**
 * Types private values while the network lets nothing out, then reads them back. A page that saves by itself cannot do
 * so unseen: Toro stops, names what the page wants to send and asks. With that permission only the reviewed address
 * may receive the draft.
 */
export async function complete(
  t: TaskRun, browser: TaskBrowser, provider: Provider, entries: Entry[], content: Record<string, Value>,
  work: () => Promise<void> = async () => {},
): Promise<void> {
  const path = t.fact<string>("_autosave");
  const draft: EffectDraft = {
    kind: "remote_draft", scope: "", origin: provider.origin, account: provider.account,
    payload: { ...content, salvataggio: path ?? "" }, business: digest(["draft", t.id, path ?? "", content]), ttlMs: DRAFT_TTL_MS,
  };
  const question = "Questo sito salva quello che scrivo prima dell'invio. Posso salvare lì questa bozza? Non verrà trasmessa.";
  let permit: Permit | undefined;
  let replay = false;
  if (path !== undefined) {
    // Rebuilding a preview does not spend the same save permission a second time.
    const saved = t.ledger.effects(t.id).find((effect) => effect.kind === "remote_draft" &&
      ["claimed", "verified", "uncertain"].includes(effect.state) && t.ledger.matches(effect, draft));
    if (saved && saved.state !== "verified") {
      t.ledger.settle(saved, "uncertain");
      throw new Stop({ status: "uncertain", result: "outcome_unverified" });
    }
    replay = !!saved;
    if (!replay) {
      t.ledger.claim(t.ctx, t.revision, t.authorize(draft, question, t.task.kind === "invoice" ? ["keep_draft"] : []), draft, []);
      permit = { origin: provider.origin, path, uses: DRAFT_REQUESTS };
    }
  }
  browser.refused();
  await browser.sealed(async () => {
    for (const { control, value, files } of entries) {
      t.alive();
      if (files) await browser.attach(control.ref, files);
      else if (control.role === "combobox") await browser.select(control.ref, optionFor(control, value) ?? value);
      else await browser.fill(control.ref, value);
    }
    for (const { control, value, files } of entries) {
      const shown = await browser.value(control.ref);
      const wanted = files ? files.map(({ name }) => name).join() : control.role === "combobox" ? optionFor(control, value) ?? value : value;
      // A page may use its own line endings
      if (shown.replace(/\r\n/g, "\n").trim() !== wanted.trim()) throw review("form_not_verified");
    }
    await work();
  }, permit);
  t.alive();
  const denied = browser.refused().filter((entry) => !replay || entry.method !== "POST" || entry.path !== path);
  const [refused] = denied;
  if (refused) {
    if (path !== undefined || !/\/(?:auto[-_]?save|drafts?|bozz[ae]|salva[-_]?bozza)\/?$/i.test(refused.path) ||
        denied.some((entry) => entry.method !== "POST" || entry.path !== refused.path)) throw review("draft_not_bounded");
    t.put("_autosave", refused.path, "portal");
    t.event("draft_autosave", "blocked");
    t.authorize({ ...draft, payload: { ...content, salvataggio: refused.path }, business: digest(["draft", t.id, refused.path, content]) },
      question, t.task.kind === "invoice" ? ["keep_draft"] : []);
  }
  const claimed = permit && t.latest("remote_draft");
  if (claimed?.state === "claimed") t.ledger.settle(claimed, "verified");
}
