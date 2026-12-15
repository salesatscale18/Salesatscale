/**
 * "How the agent presents the price" (owner, 15 Dec 2026, design 2A), chat only, pure:
 * - pricePresentationOf: the company's text, or the platform default (P1).
 * - create_quote's view (v2ResultForModel): present_price right after price_logic ({ how, from, always }: P2), live and
 *   replayed; a price_logic stored before 15 Dec (`order`, `parts`) replays without its `order`, with present_price; a
 *   quote with no price_logic (made on a call) gets none; other tools never get it.
 * - replayHistory: the version's playbook decides present_price of a replayed quote (today's text).
 * - stepContent: the Quote step's `presentation`.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { DEFAULT_PRICE_PRESENTATION, pricePresentationOf } from "@/lib/agent/quote-presentation";
import { PRESENT_PRICE_ALWAYS, v2ResultForModel } from "@/lib/agent/v2/tools";
import { quoteNext, replayHistory } from "@/lib/agent/v2/turn";
import { historyToolUseId, type StoredCall } from "@/lib/agent/history";
import { stepContent } from "@/lib/agent/step-content";
import { resolveFlow } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";

const OWN = "Lead with the monthly fee, then the one-time total. Never list more than two items.";
const base = defaultPlaybook("Polar", 500);
const own = { ...base, quotePresentation: { order: "items_then_totals", guidance: OWN } } as unknown as Playbook;

const NEW_LOGIC = {
  amounts: "before VAT, said with no VAT words",
  lines: ["3 × fridge sensor: ₪1,500.00", "1 × gateway: ₪559.32", "monitoring plan: ₪76.27 a month", "Installation: included"],
  unit_prices: ["each fridge sensor: ₪500.00", "each gateway: ₪559.32"],
  totals: ["the one-time total: ₪2,059.32", "the monthly total: ₪76.27 a month"],
};
const OLD_LOGIC = {
  order: "the price logic: each main product's unit price, then the quantities, then each total",
  amounts: "before VAT, said with no VAT words",
  parts: ["each fridge sensor: ₪500.00", "each gateway: ₪559.32", "for 3 × fridge sensor, 1 × gateway, monitoring plan and Installation", "the one-time total: ₪2,059.32", "the monthly total: ₪76.27 a month"],
};
const ready = (logic: unknown) => ({ ok: true, quote: "T-1 v1", status: "ready", totals: { one_time: "₪2,059.32" }, price_logic: logic, buyer_sees: "the quote card" });

describe("pricePresentationOf", () => {
  it("the platform default (P1) when nothing is written; the company's text otherwise", () => {
    expect(DEFAULT_PRICE_PRESENTATION).toBe("Up to three lines on the quote: each line with its price, then the total. More lines: the total, what it includes in one sentence, and that the full breakdown is in the quote.");
    expect(pricePresentationOf(base)).toEqual({ how: DEFAULT_PRICE_PRESENTATION, own: false });
    expect(pricePresentationOf(null)).toEqual({ how: DEFAULT_PRICE_PRESENTATION, own: false });
    expect(pricePresentationOf({ quotePresentation: { order: "monthly_first", note: "n" } })).toEqual({ how: DEFAULT_PRICE_PRESENTATION, own: false });
    expect(pricePresentationOf({ quotePresentation: { guidance: "   " } })).toEqual({ how: DEFAULT_PRICE_PRESENTATION, own: false });
    expect(pricePresentationOf(own)).toEqual({ how: OWN, own: true });
  });
});

describe("create_quote as the chat model reads it: present_price (view only)", () => {
  it("live: right after price_logic, from the platform default or this seller; the fixed line (P2) always", () => {
    const def = v2ResultForModel("create_quote", ready(NEW_LOGIC), { next: "n" }, undefined, pricePresentationOf(base));
    expect(def.price_logic).toEqual(NEW_LOGIC);
    expect(def.present_price).toEqual({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default", always: PRESENT_PRICE_ALWAYS });
    expect(PRESENT_PRICE_ALWAYS).toBe("every amount you say comes from price_logic; a buyer who asks what one item costs gets it from there");
    expect(Object.keys(def)).toEqual(["ok", "quote", "status", "totals", "price_logic", "present_price", "buyer_sees", "next"]);
    const mine = v2ResultForModel("create_quote", ready(NEW_LOGIC), {}, undefined, pricePresentationOf(own));
    expect(mine.present_price).toEqual({ how: OWN, from: "this seller", always: PRESENT_PRICE_ALWAYS });
  });

  it("never on the stored result: the view is a copy", () => {
    const stored = ready(NEW_LOGIC);
    const before = JSON.stringify(stored);
    v2ResultForModel("create_quote", stored, {}, undefined, pricePresentationOf(own));
    expect(JSON.stringify(stored)).toBe(before);
    expect(stored).not.toHaveProperty("present_price");
  });

  it("a price_logic stored before 15 Dec (order, parts): its order is dropped, its figures stay, present_price is added", () => {
    const v = v2ResultForModel("create_quote", ready(OLD_LOGIC), {}, undefined, pricePresentationOf(base));
    expect(v.price_logic).toEqual({ amounts: OLD_LOGIC.amounts, parts: OLD_LOGIC.parts });
    expect(v.present_price).toMatchObject({ from: "platform default" });
    expect(JSON.stringify(v)).not.toContain("in its order");
  });

  it("no price_logic (a held quote, a refusal, a quote made on a call): nothing added; other tools: never", () => {
    const held = { ok: true, status: "awaiting_seller_approval", totals: {} };
    expect(v2ResultForModel("create_quote", held, {}, undefined, pricePresentationOf(own))).toEqual(held);
    expect(v2ResultForModel("check_fit", { ok: true, price_logic: NEW_LOGIC }, {}, undefined, pricePresentationOf(own))).not.toHaveProperty("present_price");
    // Without the presentation (an old caller): price_logic as stored, minus an old order.
    expect(v2ResultForModel("create_quote", ready(NEW_LOGIC))).not.toHaveProperty("present_price");
  });

  it("the next (P3) presents the price as present_price says", () => {
    expect(quoteNext({ status: "ready", price_logic: NEW_LOGIC })).toBe(
      "present the price as present_price says, in your own words, every amount before VAT, with no VAT words unless the buyer asked about VAT; then your reply is the close: offer the order form as the next step, with the delivery from delivery_by; the quote card gives every line",
    );
    expect(quoteNext({ status: "ready" })).not.toContain("present_price");
  });
});

describe("replayHistory: a replayed quote reads today's present_price", () => {
  const call = (id: string, logic: unknown): StoredCall => ({ id, messageId: "m", sequence: 0, name: "create_quote", input: {}, result: ready(logic), outcome: "ok" });
  const history = (ids: string[]): Anthropic.Beta.BetaMessageParam[] => [
    { role: "user", content: ids.map((id) => ({ type: "tool_result" as const, tool_use_id: historyToolUseId(id), content: "stored" })) },
  ];
  const contents = (h: Anthropic.Beta.BetaMessageParam[]) => (h[0].content as { content: string }[]).map((b) => JSON.parse(b.content) as Record<string, unknown>);

  it("old and new stored shapes, with the version's playbook", () => {
    const h = history(["old", "new"]);
    replayHistory(h, [call("old", OLD_LOGIC), call("new", NEW_LOGIC)], undefined, own);
    const [o, n] = contents(h);
    expect(o.price_logic).toEqual({ amounts: OLD_LOGIC.amounts, parts: OLD_LOGIC.parts });
    expect(o.present_price).toEqual({ how: OWN, from: "this seller", always: PRESENT_PRICE_ALWAYS });
    expect(n.price_logic).toEqual(NEW_LOGIC);
    expect(n.present_price).toEqual({ how: OWN, from: "this seller", always: PRESENT_PRICE_ALWAYS });
    // No `next` on a replayed result (as before).
    expect(n).not.toHaveProperty("next");
    const d = history(["new"]);
    replayHistory(d, [call("new", NEW_LOGIC)]);
    expect(contents(d)[0].present_price).toMatchObject({ how: DEFAULT_PRICE_PRESENTATION, from: "platform default" });
  });
});

describe("stepContent: the Quote step's presentation", () => {
  const flow = resolveFlow(undefined);
  it("only the Quote step; the company's text or the platform default", () => {
    for (const id of SALES_STAGE_IDS) {
      const c = stepContent(base, flow, id)!;
      if (c.kind === "quote_close") expect(c.presentation).toEqual({ text: DEFAULT_PRICE_PRESENTATION, own: false });
      else expect(c).not.toHaveProperty("presentation");
    }
    expect(stepContent(own, flow, "quote_close")!.presentation).toEqual({ text: OWN, own: true });
  });
});
