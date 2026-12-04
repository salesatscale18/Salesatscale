/**
 * A test call's create_quote result (results as data, 1 Dec 2026): the totals' amount phrases as say_in_order labels
 * them ("the total today: <phrase>, including VAT", "the monthly total: <phrase> a month, including VAT"), or as a lean
 * test call's short quote does (4 Dec 2026: "each <item>: <phrase>", "the one-time total: <phrase>", "the total:
 * <phrase>", "the monthly total: <phrase> a month"; before VAT, no VAT words).
 */
export function quoteTotals(q: Record<string, unknown> | null | undefined): { today: string; monthly: string; units: string[] } {
  const list = (Array.isArray(q?.say_in_order) ? q.say_in_order : []).map(String);
  const strip = (e: string | undefined, label: RegExp, tail: RegExp) => (e ? e.replace(/^with the discount, /, "").replace(label, "").replace(tail, "") : "");
  const today = /^the (total today|one-time total|total): /;
  return {
    // Each item's first unit price phrase ("twelve … sensors at <phrase> each, one time"; "each <item>: <phrase>"), in the list's order.
    units: list.map((e) => / at (.+?) each\b/.exec(e)?.[1] ?? /^each [^:]+: (.+?)(?:, plus .*)?$/.exec(e)?.[1]).filter((x): x is string => !!x),
    today: strip(list.find((e) => today.test(e.replace(/^with the discount, /, ""))), today, /, including VAT$/),
    monthly: strip(list.find((e) => /(^|, )the monthly total: /.test(e)), /^the monthly total: /, / a month(, including VAT)?$/),
  };
}
