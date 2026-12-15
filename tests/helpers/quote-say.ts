/**
 * A test call's create_quote result (results as data, 1 Dec 2026): the totals' amount phrases as say_in_order labels
 * them ("the total today: <phrase>, including VAT", "the monthly total: <phrase> a month, including VAT"), or as a lean
 * test call's short quote does (4 Dec 2026: "each <item>: <phrase>", "the one-time total: <phrase>", "the total:
 * <phrase>", "the monthly total: <phrase> a month"; before VAT, no VAT words), or as a quote presented by the text
 * gives them (15 Dec 2026: price_logic or say, its unit_prices and totals).
 */
export function quoteTotals(q: Record<string, unknown> | null | undefined): { today: string; monthly: string; units: string[] } {
  // A lean call's quote presented by the text (15 Dec 2026, lib/voice-guarded/present-price.ts): its unit prices and
  // totals in price_logic (results as data) or in say (the result contract).
  const groups = (g: unknown) => {
    const o = g && typeof g === "object" ? (g as Record<string, unknown>) : null;
    return o && Array.isArray(o.totals) ? [...(Array.isArray(o.unit_prices) ? o.unit_prices : []), ...o.totals] : null;
  };
  const list = (Array.isArray(q?.say_in_order) ? q.say_in_order : groups(q?.price_logic) ?? groups(q?.say) ?? []).map(String);
  const strip = (e: string | undefined, label: RegExp, tail: RegExp) => (e ? e.replace(/^with the discount, /, "").replace(label, "").replace(tail, "") : "");
  const today = /^the (total today|one-time total|total): /;
  return {
    // Each item's first unit price phrase ("twelve … sensors at <phrase> each, one time"; "each <item>: <phrase>"), in the list's order.
    units: list.map((e) => / at (.+?) each\b/.exec(e)?.[1] ?? /^each [^:]+: (.+?)(?:, plus .*)?$/.exec(e)?.[1]).filter((x): x is string => !!x),
    today: strip(list.find((e) => today.test(e.replace(/^with the discount, /, ""))), today, /, including VAT$/),
    monthly: strip(list.find((e) => /(^|, )the monthly total: /.test(e)), /^the monthly total: /, / a month(, including VAT)?$/),
  };
}

/**
 * What a contract result (the pilot on) gives to say about the price, as one list: say.parts (in the seller's order),
 * or, for a quote or offer presented by the text (15 Dec 2026), its unit prices then its totals (say.unit_prices,
 * say.totals): what a reply that says the price logic says.
 */
export function sayPriceParts(r: Record<string, unknown> | null | undefined): string[] {
  const say = r?.say && typeof r.say === "object" ? (r.say as Record<string, unknown>) : null;
  if (!say) return [];
  if (Array.isArray(say.parts)) return say.parts.map(String);
  return [...(Array.isArray(say.unit_prices) ? say.unit_prices : []), ...(Array.isArray(say.totals) ? say.totals : [])].map(String);
}
