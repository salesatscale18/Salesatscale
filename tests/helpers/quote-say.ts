/**
 * A test call's create_quote result (results as data, 1 Dec 2026): the totals' amount phrases as say_in_order labels
 * them ("the total today: <phrase>, including VAT", "the monthly total: <phrase> a month, including VAT").
 */
export function quoteTotals(q: Record<string, unknown> | null | undefined): { today: string; monthly: string; units: string[] } {
  const list = (Array.isArray(q?.say_in_order) ? q.say_in_order : []).map(String);
  const strip = (e: string | undefined, label: RegExp, tail: RegExp) => (e ? e.replace(/^with the discount, /, "").replace(label, "").replace(tail, "") : "");
  return {
    // Each item's first unit price phrase ("twelve … sensors at <phrase> each, one time"), in the list's order.
    units: list.map((e) => / at (.+?) each\b/.exec(e)?.[1]).filter((x): x is string => !!x),
    today: strip(list.find((e) => /(^|, )the total today: /.test(e)), /^the total today: /, /, including VAT$/),
    monthly: strip(list.find((e) => /(^|, )the monthly total: /.test(e)), /^the monthly total: /, / a month(, including VAT)?$/),
  };
}
