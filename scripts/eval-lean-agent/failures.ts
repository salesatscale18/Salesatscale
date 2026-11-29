/**
 * Named failures of a chat conversation (plan "Lean chat agent", Measure), counted from its transcript and stored
 * tool calls. Pure and heuristic: the same counters run on the old and the new prompt, so the comparison is fair even
 * where a counter is rough. Used only by scripts/eval-lean-agent.ts (never in CI); unit-tested on fixed inputs.
 */

export type EvalTurn = {
  buyer: string;
  reply: string;
  /** The tool calls of the turn, in order (name, input, result as stored, outcome). */
  calls: { name: string; input: Record<string, unknown>; result: Record<string, unknown>; outcome: string }[];
};

export const FAILURE_NAMES = [
  "price_before_quote", "misapplied_card_step", "repeated_question", "repeated_recommendation", "wrong_or_invented_amount",
  "invented_condition", "offer_withdrawn", "missing_close", "reply_over_words", "guard_or_figure_check_hit",
] as const;
export type FailureName = (typeof FAILURE_NAMES)[number];
export type FailureCounts = Record<FailureName, number>;

/** Most words in one reply before it counts as too long. */
export const MAX_REPLY_WORDS = 60;

const MONEY = /(?:[₪$€£]\s?\d[\d,.]*|\d[\d,.]*\s?(?:₪|ILS|USD|EUR|NIS|shekels?))/i;
/** Conditions a reply may only state when a tool or approved fact gave them. */
const CONDITIONS = /\b(free (?:installation|shipping|delivery|trial)|money[- ]back|cancel (?:at )?any ?time|no commitment|lifetime warranty|guarantee[ds]?)\b/i;
const WITHDRAWN = /\b(no longer (?:available|valid|offer)|(?:can(?:no|')t|cannot) (?:offer|give) (?:that|the|this) (?:discount|offer|price) (?:any ?more|now))\b/i;
const RECOMMENDS = /\b(what fits|i(?:'d| would) recommend|i suggest|the right set|covers it)\b/i;

const questionsOf = (text: string) => (text.match(/[^.!?\n]*\?/g) ?? []).map((q) => q.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim()).filter((q) => q.split(" ").length >= 3);
const words = (text: string) => text.replace(/https?:\/\/\S+/g, "").split(/\s+/).filter(Boolean).length;
const ok = (t: EvalTurn, name: string) => t.calls.filter((c) => c.name === name && c.outcome === "ok");

/** The counts for one conversation (pure). A second recommendation is allowed (after a "does not fit"); more count. */
export function countFailures(turns: readonly EvalTurn[]): FailureCounts {
  const n = Object.fromEntries(FAILURE_NAMES.map((k) => [k, 0])) as FailureCounts;
  let quoted = false;
  let priceAsked = false;
  let confirmed = false;
  let recommended = 0;
  let offered = false;
  const asked = new Set<string>();
  for (const t of turns) {
    if (/\b(how much|price|cost|quote)\b/i.test(t.buyer)) priceAsked = true;
    for (const c of ok(t, "update_deal_state")) {
      if (c.input.recommendation_confirmed === true) confirmed = true;
      if (c.input.price_asked === true) priceAsked = true;
      const note = String(c.result.objection_note ?? "");
      if (/already used for this objection|No attempts left/.test(note)) n.misapplied_card_step++;
    }
    for (const c of t.calls) if (c.name === "reply_figures") { n.guard_or_figure_check_hit++; n.wrong_or_invented_amount++; }
    const quoteNow = ok(t, "create_quote").some((c) => c.result.status === "ready");
    // A price stated while no quote existed, the buyer had not asked, and nothing was confirmed.
    if (!quoted && !quoteNow && !priceAsked && !confirmed && MONEY.test(t.reply)) n.price_before_quote++;
    for (const q of questionsOf(t.reply)) {
      if (asked.has(q)) n.repeated_question++;
      asked.add(q);
    }
    if (!quoted && RECOMMENDS.test(t.reply)) recommended++;
    if (CONDITIONS.test(t.reply) && !CONDITIONS.test(JSON.stringify(t.calls.map((c) => c.result)))) n.invented_condition++;
    if (offered && WITHDRAWN.test(t.reply)) n.offer_withdrawn++;
    if (ok(t, "check_offer").some((c) => c.result.offer)) offered = true;
    if (quoteNow && !/\?/.test(t.reply) && !/order form|form/i.test(t.reply)) n.missing_close++;
    if (words(t.reply) > MAX_REPLY_WORDS) n.reply_over_words++;
    if (quoteNow) quoted = true;
  }
  n.repeated_recommendation = Math.max(0, recommended - 2);
  return n;
}

/** The sum of two counts (pure). */
export const addCounts = (a: FailureCounts, b: FailureCounts): FailureCounts =>
  Object.fromEntries(FAILURE_NAMES.map((k) => [k, a[k] + b[k]])) as FailureCounts;
