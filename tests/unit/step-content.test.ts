/**
 * One resolver for a step's content (steps manager WP3): the platform table of which card belongs to which step kind
 * (lib/sales-core/step-cards.ts) and `stepContent` (lib/agent/step-content.ts), read by the chat stage block, the stable
 * prompt's "## Sales plays" fallback (stageShowsPlay) and the Conversation flow screen. Pure.
 */
import { describe, expect, it } from "vitest";
import { PLAY_KEYS, type Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { flowShowsCard, stepCards, stepContent } from "@/lib/agent/step-content";
import { flowView } from "@/lib/agent/flow-view";
import { stageShowsPlay } from "@/lib/agent/v2/sale-cards";
import { DEFAULT_FLOW, resolveFlow, SALES_STAGE_IDS, STEP_KINDS } from "@/lib/sales-core";
import { STEP_CARD_PLAYS, stepCardPlays } from "@/lib/sales-core/step-cards";

const flowOff = (off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });
const base = defaultPlaybook("Polar", 500);
const STAGES = { understand: { title: "Discovery", goal: "Learn the kitchen.", questions: ["Who cleans the fridges?"] }, recommend: { questions: ["Any brand you prefer?"] } };
const withFlow = (off: string[], extra: Partial<Playbook> = {}) => ({ ...base, ...extra, flow: flowOff(off), stages: STAGES }) as unknown as Playbook;

describe("the platform table", () => {
  it("need at Understand; fit at Understand and Recommend; no other kind carries a card", () => {
    expect(STEP_CARD_PLAYS).toEqual({ understand: ["need", "fit"], recommend: ["fit"] });
    for (const kind of STEP_KINDS) {
      if (kind !== "understand" && kind !== "recommend") expect(stepCardPlays(kind), kind).toEqual([]);
    }
    // Only play keys the playbook has.
    for (const k of Object.values(STEP_CARD_PLAYS).flat()) expect(PLAY_KEYS).toContain(k);
  });
});

describe("stepContent", () => {
  it("the standard flow: numbers, platform texts, Understand's fields, Order form's fields, cards by kind", () => {
    const p = { ...base, fields: [...base.fields, { key: "company_id", label: " Company ID ", stage: "before_order_form" as const }] };
    const flow = resolveFlow(undefined);
    const all = SALES_STAGE_IDS.map((id) => stepContent(p, flow, id)!);
    expect(all.map((c) => [c.id, c.number, c.on, c.ownTitle, c.ownGoal])).toEqual(SALES_STAGE_IDS.map((id, i) => [id, i + 1, true, false, false]));
    const u = all[1]!;
    expect(u.questions.fields.map((f) => f.key)).toEqual(base.fields.filter((f) => f.stage !== "before_order_form" && f.label.trim()).map((f) => f.key));
    expect(u.questions.orderFields).toEqual([]);
    expect(all[4]!.questions.orderFields).toEqual(p.fields.filter((f) => f.stage === "before_order_form" && f.label.trim()).map((f) => ({ key: f.key, label: f.label.trim() })));
    expect(all[4]!.questions.orderFields.at(-1)).toEqual({ key: "company_id", label: "Company ID" });
    expect(all[4]!.questions.fields).toEqual([]);
    expect(u.cards).toEqual([{ key: "need", own: false }, { key: "fit", own: false }]);
    expect(all[2]!.cards).toEqual([{ key: "fit", own: false }]);
    expect(all.filter((c) => c.kind !== "understand" && c.kind !== "recommend").every((c) => c.cards.length === 0)).toBe(true);
    expect(stepContent(p, flow, "nope")).toBeNull();
  });

  it("the company's texts; a step that is off keeps its content and has no number", () => {
    const p = withFlow(["recommend"], { plays: { fit: { own: { when: "w", do: ["d"], example: "e", notThis: "n" } } } });
    const flow = resolveFlow(p.flow);
    const u = stepContent(p, flow, "understand")!;
    expect(u).toMatchObject({ on: true, number: 2, title: "Discovery", ownTitle: true, goal: "Learn the kitchen.", ownGoal: true });
    expect(u.questions.extra).toEqual(["Who cleans the fridges?"]);
    expect(u.cards).toEqual([{ key: "need", own: false }, { key: "fit", own: true }]);
    const r = stepContent(p, flow, "recommend")!;
    expect(r).toMatchObject({ on: false, number: null, ownTitle: false });
    expect(r.questions.extra).toEqual(["Any brand you prefer?"]);
    expect(stepContent(p, flow, "quote_close")!.number).toBe(3);
  });

  it("stepCards reads the step's kind", () => {
    expect(stepCards(null, { id: "understand", kind: "understand" }).map((c) => c.key)).toEqual(["need", "fit"]);
    expect(stepCards(undefined, { id: "after", kind: "after" })).toEqual([]);
  });
});

describe("one rule for chat and the screen", () => {
  const FLOWS = [[], ["understand"], ["recommend"], ["understand", "recommend"]];
  it("stageShowsPlay is flowShowsCard over the version's flow: today's rule for every on/off arrangement", () => {
    for (const off of FLOWS) {
      const p = { flow: flowOff(off) };
      for (const k of PLAY_KEYS) {
        const expected = k === "need" ? !off.includes("understand") : k === "fit" ? !(off.includes("understand") && off.includes("recommend")) : false;
        expect(stageShowsPlay(p, k), `${off.join("+")} ${k}`).toBe(expected);
        expect(flowShowsCard(resolveFlow(p.flow), k)).toBe(expected);
      }
    }
    expect(PLAY_KEYS.filter((k) => flowShowsCard(DEFAULT_FLOW, k))).toEqual(["need", "fit"]);
  });

  it("the screen's cards per step are the resolver's, for the steps that are on", () => {
    for (const off of FLOWS) {
      const p = withFlow(off);
      const flow = resolveFlow(p.flow);
      for (const s of flowView(p).steps) {
        const c = stepContent(p, flow, s.id)!;
        expect(s.cards, `${off.join("+")} ${s.id}`).toEqual(s.on ? c.cards : []);
        expect(s.questions).toEqual(c.questions.extra);
      }
    }
  });
});
