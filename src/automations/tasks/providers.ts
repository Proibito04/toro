import { digest } from "./ledger.js";
import { review, type TaskRun } from "./run.js";
import { mask } from "./text.js";
import type { Provider } from "./types.js";

const identity = (provider: Provider) => digest([provider.id, provider.origin, provider.account, provider.handoffOrigins ?? []]);

/** The site to use. A name that Toro cannot place, or an address nobody has verified, is the owner's decision. */
export async function choose(t: TaskRun, name: string | null): Promise<Provider> {
  const { kind } = t.task;
  const named = name ? await t.deps.providers.find(kind, name) : [];
  const list = named.length ? named : await t.deps.providers.find(kind, null);
  t.alive();
  if (!list.length) throw review("provider_unknown");
  const selected = t.fact<string>("providerId");
  const chosen = list.find(({ id }) => id === selected);
  const reviewed = t.fact<string>("_providerIdentity");
  if (reviewed && (!chosen || identity(chosen) !== reviewed)) throw review("account_mismatch");
  // The directory can change between the question and the owner's answer.
  const offered = t.fact<string[]>("_providerOptions");
  const [only] = list;
  const clear = !selected && list.length === 1 && only.verified && (named.length > 0 || !name);
  const provider = chosen && (reviewed || offered?.includes(identity(chosen))) ? chosen : clear ? only : undefined;
  if (provider) {
    if (!chosen) t.put("providerId", provider.id, "directory");
    if (!reviewed) {
      t.put("_origin", provider.origin, "directory");
      t.put("_accountScope", digest([provider.id, provider.account]), "directory");
      t.put("_maskedAccount", mask(provider.account), "directory");
      t.put("_providerIdentity", identity(provider), "directory");
      t.drop("_providerOptions");
    }
    return provider;
  }
  t.drop("providerId");
  t.put("_providerOptions", list.map(identity), "directory");
  return t.choose(list.length === 1 ? "Vuoi usare questo sito? Controlla l'indirizzo." : "Quale sito devo usare?", "providerId",
    list.map(({ id, name: label, origin, verified, account }) => ({
      id, label: `${label} · ${new URL(origin).host}`, details: { indirizzo: origin, account: mask(account), verificato: verified },
    })));
}
