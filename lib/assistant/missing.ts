/**
 * "Missing in settings" (owner feedback, 1 Dec): what the assistant should ask the owner for, in essentials order.
 * 1. The go-live essentials (lib/accounts/essentials.ts over goLiveChecks), in their order. Their "prices" item is
 *    the "no live price list" check.
 * 2. Empty company fields the essentials do not cover (the address).
 * 3. The agent's playbook (draft, else live, else the default): an empty goal, no questions to ask, objections
 *    with no answer, offers that are on with no terms.
 * The sales settings (Playbook › How a deal closes › Prices and quote) are never listed: their defaults are fine.
 * Read only. Each item has an id (stable, for tests and the code-built greeting), a short text for the model's
 * turn context (agent-facing wording, lib/assistant/wording.ts) and the page where it is filled in.
 */
import type { Db } from "@/db/types";
import type { SellerAccount } from "@/db/schema";
import { goLiveChecks, loadGoLiveInput } from "@/lib/accounts/go-live";
import { essentialsOf } from "@/lib/accounts/essentials";
import { listVersions } from "@/lib/agent/service";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { offersOf, PERCENT_TYPES } from "@/lib/agent/offer-settings";
import { MISSING_TEXT, type MissingId } from "./wording";

export type MissingItem = { id: MissingId; text: string; path: string; essential: boolean };

const blank = (s: string | null | undefined) => !s || !s.trim();

/** The missing items, essentials first. `max` keeps the list short for the turn context. */
export async function missingSettings(db: Db, account: SellerAccount, max = 8): Promise<MissingItem[]> {
  const [input, versions] = await Promise.all([loadGoLiveInput(db, account), listVersions(db, account.id)]);
  const result = goLiveChecks(input);
  const out: MissingItem[] = [];
  const add = (id: MissingId, path: string, essential: boolean, detail?: string) => out.push({ id, text: MISSING_TEXT[id](detail ?? ""), path, essential });

  for (const e of essentialsOf(result, { sourcesDone: true }).items) {
    if (e.done || e.id === "whatsapp") continue;
    const check = result.checks.find((c) => c.id === e.id);
    const detail = check ? String(check.data.missing ?? "") : "";
    add(e.id, e.fixPath ?? "/setup/go-live", true, detail);
  }
  if (blank(account.address)) add("company_address", "/setup/company", false);

  const shown = (versions.find((v) => v.status === "draft") ?? versions.find((v) => v.status === "live"))?.playbook
    ?? defaultPlaybook(account.tradeName, account.maxDiscountBp);
  if (blank(shown.goal)) add("playbook_goal", "/setup/playbook", false);
  if (!(shown.fields ?? []).length) add("playbook_fields", "/setup/playbook", false);
  const unanswered = (shown.objections ?? []).filter((o) => blank(o.answer)).map((o) => `"${o.objection}"`);
  if (unanswered.length) add("objection_answers", "/setup/playbook", false, unanswered.slice(0, 5).join(", "));
  const noTerms = offersOf(shown).filter((o) => o.on && PERCENT_TYPES.includes(o.type) && !o.percentBp).map((o) => o.type);
  if (noTerms.length) add("offer_terms", "/setup/playbook", false, noTerms.join(", "));
  return out.slice(0, max);
}
