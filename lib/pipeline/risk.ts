/**
 * Approve by risk (setup by talking, idea 4): which open suggestions may be
 * approved in one go and which must be approved one by one.
 *
 * - "money_legal": limits (discount cap, custom pricing, meeting/hand-off
 *   triggers, exceptions) always; any other suggestion whose text names money
 *   or a legal promise (a percentage, an amount, a discount, a refund, a
 *   warranty, a contract, payment terms...). These are approved alone, with
 *   what they change shown first.
 * - "alone": a suggested own play card. Not money, but it replaces the
 *   default card of a play, so it is decided on its own (as before). The same
 *   goes for any item that would replace text the company already has (its
 *   goal, tone or opening, the answer of an objection in the playbook, or a
 *   never-do rule, question or play fact a suggestion names in `updates`):
 *   the caller passes what merging would do (lib/pipeline/merge.ts).
 * - "low": everything else: goal, tone, fields, discovery questions,
 *   objection answers, never-do rules, the opener, play facts and catalog item
 *   texts. They go into the agent draft (item texts into the catalog draft);
 *   nothing reaches buyers until the owner publishes.
 *
 * Never-do rules are low risk: they only narrow what the agent says, they
 * merge into the draft playbook (not live) and they cannot set a price, a
 * discount, an offer or a legal text. A never-do rule that names money or a
 * legal promise is caught by the text check like any other text.
 *
 * Pure: the page and the server action use the same function, so the server
 * decides what "Approve all low-risk" accepts.
 */
import type { MergeOutcome } from "./merge";
import type { SuggestionKind, SuggestionPayload } from "./validate";

export type SuggestionRisk = "low" | "money_legal" | "alone";

/** Words and patterns that make a text a money or legal item (English and Hebrew). */
const MONEY_LEGAL: RegExp[] = [
  /\d\s?%|%\s?\d/,
  /[$€£₪]\s?\d|\d[\d,.]*\s?(?:₪|\$|€|£|usd|eur|ils|nis|gbp|shekels?|dollars?|euros?)\b/i,
  /\b(?:discount|rebate|refund|coupon|promo(?:tion)?\s?code|voucher|cash\s?back|money[-\s]back|waive|free of charge|for free|free trial|free shipping|free install\w*|instal(?:l)?ments?|payment terms?|bank (?:details|transfer|account)|deposit)/i,
  /\b(?:warrant(?:y|ies)|guarantee[ds]?|contract|liabilit(?:y|ies)|terms and conditions|legal|lawyer|consent|gdpr|privacy|record(?:ing|ed)? (?:the )?call)/i,
  /הנח[הות]|החזר|זיכוי|חינם|ללא תשלום|תשלומים|אחריות|חוזה|הסכם|מבצע|קופון|פרטיות|הסכמה|הקלטה/,
];

/**
 * Payload keys that hold no seller-facing text (ids, enums, call outcomes), `updates`: the text an item
 * replaces (already in the playbook; the "replaces" outcome makes the item one to decide alone), and `sameAs`: the
 * identity key of a waiting suggestion (same-meaning.ts), never shown.
 */
const SKIP_KEYS = new Set(["kind", "key", "stage", "outcome", "play", "sku", "setting", "askedInCalls", "updates", "sameAs"]);

function texts(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) if (!SKIP_KEYS.has(k)) texts(x, out);
  }
  return out;
}

/** True when the text names money or a legal promise. */
export function mentionsMoneyOrLegal(text: string): boolean {
  return MONEY_LEGAL.some((re) => re.test(text));
}

export function suggestionRisk(s: { kind: SuggestionKind; payload: SuggestionPayload }, outcome?: Pick<MergeOutcome, "result">): SuggestionRisk {
  if (s.kind === "limit") return "money_legal";
  if (s.kind === "play_card") return "alone";
  if (mentionsMoneyOrLegal(texts(s.payload).join("\n"))) return "money_legal";
  return outcome?.result === "replaces" ? "alone" : "low";
}

/** The kinds "Approve all low-risk" may accept (each item is still checked with suggestionRisk). */
export const LOW_RISK_KINDS: readonly SuggestionKind[] = [
  "goal", "tone", "field", "discovery_question", "objection", "never", "opener", "play_content", "catalog_item",
];

/** Open suggestions split by risk, in their stored order. */
export function groupByRisk<T extends { id?: string; kind: SuggestionKind; payload: SuggestionPayload; status: string }>(items: T[], preview?: ReadonlyMap<string, MergeOutcome>): Record<SuggestionRisk, T[]> {
  const out: Record<SuggestionRisk, T[]> = { low: [], money_legal: [], alone: [] };
  for (const s of items) if (s.status === "suggested") out[suggestionRisk(s, s.id ? preview?.get(s.id) : undefined)].push(s);
  return out;
}
