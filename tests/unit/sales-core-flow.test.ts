/**
 * The conversation flow as data (lib/sales-core/flow.ts, flow engine phase 1): the default flow and the resolver.
 * Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { ACTION_IDS, DEFAULT_FLOW, resolveFlow, SALES_STAGE_IDS, type StoredFlow } from "@/lib/sales-core";

describe("DEFAULT_FLOW", () => {
  it("has the six stage ids, in SALES_STAGE_IDS order, id equal to kind, all on", () => {
    expect(DEFAULT_FLOW.v).toBe(1);
    expect(DEFAULT_FLOW.steps.map((s) => s.id)).toEqual([...SALES_STAGE_IDS]);
    for (const s of DEFAULT_FLOW.steps) {
      expect(s.kind).toBe(s.id);
      expect(s.on).toBe(true);
      expect(s.allow).toEqual([...ACTION_IDS]);
      // No company text: titles and goals come from the stage definitions.
      expect(s.title).toBeUndefined();
      expect(s.goal).toBeUndefined();
    }
  });

  it("only Quote and close has an enterWhen; After is never done", () => {
    expect(DEFAULT_FLOW.steps.filter((s) => s.enterWhen).map((s) => s.id)).toEqual(["quote_close"]);
    expect(DEFAULT_FLOW.steps.at(-1)?.doneWhen).toEqual({ any: [] });
  });

  it("the conditions of the B3 table", () => {
    const B = { is: "facts_known", of: "before_quote" };
    const by = Object.fromEntries(DEFAULT_FLOW.steps.map((s) => [s.id, s]));
    expect(by.open.doneWhen).toEqual({ is: "agent_spoke" });
    expect(by.understand.doneWhen).toEqual({
      all: [
        { is: "agent_spoke" },
        {
          any: [
            { is: "questions_asked", atLeast: "ceiling" },
            {
              all: [
                { not: { is: "price_asked" } },
                {
                  any: [
                    { all: [B, { any: [{ is: "questions_asked", atLeast: 1 }, { is: "exchanges", atLeast: 2 }] }] },
                    { all: [{ not: B }, { is: "questions_asked", atLeast: "budget" }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(by.recommend.doneWhen).toEqual({ is: "confirmed", key: "_recommendation_confirmed" });
    expect(by.quote_close.doneWhen).toEqual({ is: "quote", in: ["ready"] });
    expect(by.quote_close.enterWhen).toEqual({ any: [{ is: "quote", in: ["awaiting_approval"] }, { all: [{ is: "price_asked" }, B] }] });
    expect(by.order_form.doneWhen).toEqual({ any: [{ is: "order_form", in: ["sent"] }, { is: "order", state: "signed" }, { is: "order", state: "paid" }] });
  });

  it("is frozen, steps and conditions included", () => {
    expect(Object.isFrozen(DEFAULT_FLOW)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FLOW.steps)).toBe(true);
    for (const s of DEFAULT_FLOW.steps) {
      expect(Object.isFrozen(s)).toBe(true);
      expect(Object.isFrozen(s.doneWhen)).toBe(true);
    }
  });
});

describe("resolveFlow (phase 1: does not read playbook.flow)", () => {
  it("returns DEFAULT_FLOW for undefined and null", () => {
    expect(resolveFlow(undefined)).toBe(DEFAULT_FLOW);
    expect(resolveFlow(null)).toBe(DEFAULT_FLOW);
  });

  it("never throws on junk, and returns DEFAULT_FLOW", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const junk: unknown[] = [
      0, 1, NaN, "", "flow", true, false, [], [1, 2], {}, { v: 2 }, { v: 1, steps: "x" }, { v: 1, steps: [null, 3] },
      { v: 1, steps: [{ id: "open", kind: "nope" }] }, Symbol("s"), () => 1, cyclic, Object.create(null),
      new Proxy({}, { get() { throw new Error("boom"); } }),
    ];
    for (const j of junk) expect(resolveFlow(j)).toBe(DEFAULT_FLOW);
  });

  it("a valid-looking stored flow is not read yet", () => {
    const stored: StoredFlow = { v: 1, outcome: "quote_given", steps: [{ id: "open", kind: "open", on: false, title: "Hello" }] };
    expect(resolveFlow(stored)).toBe(DEFAULT_FLOW);
  });
});
