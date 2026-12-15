/**
 * Cards on demand D, first step (owner, 12 Dec 2026): on a V2 chat, a company's own card and facts for "Finding the
 * real need" (need) and "Fitting the solution" (fit) are printed in the "Stage now" block of the step they belong to
 * (lib/agent/v2/stage.ts stageBlockV2) instead of the stable prompt's "## Sales plays" section, with the same lines
 * (lib/agent/v2/sale-cards.ts salePlayLines): need at Understand, fit at Understand until a recommendation was given and
 * at Recommend. "Explaining value" and "Buyer wants more or less than they need" stay up front. A company that wrote
 * nothing for these plays: the same bytes. The trace records the card given (lib/trace/build.ts stageCardsOf). Pure.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, PlayCard, Playbook } from "@/db/schema";
import { NO_STAGE_FACTS, type StageInput } from "@/lib/agent/core/stage";
import { PRICE_ASKED_KEY } from "@/lib/agent/core/facts";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { chatStablePromptV2, turnContextV2 } from "@/lib/agent/v2/prompt";
import { salePlayLines } from "@/lib/agent/v2/sale-cards";
import { NO_DONE, stageBlockV2, type DoneFlags } from "@/lib/agent/v2/stage";
import { OBJECTION_METHOD } from "@/lib/agent/v2/card-steps";
import { SALES_STAGE_IDS } from "@/lib/sales-core";
import { buildTurnRecord, stageCardsOf, type TraceCall } from "@/lib/trace/build";

const seller = { tradeName: "Polar", currency: "ILS", languages: ["en"] };
const base = defaultPlaybook("Polar", 500);
const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
const FIT_OWN: PlayCard = {
  when: "You know which sensors they need.",
  do: ["Name the smallest set that covers every fridge.", "Ask if our <role> may check the site."],
  example: "Six sensors and one gateway cover your two kitchens.",
  notThis: "Take the premium pack, just in case.",
};
const EDITED: Playbook = {
  ...base,
  callRole: "installation lead",
  plays: {
    need: { facts: [{ text: "Most kitchens have 1 sensor per fridge." }] },
    fit: { own: FIT_OWN, facts: [{ text: "One gateway covers one site." }] },
    value: { facts: [{ text: "One spoiled cold room costs 15,000-40,000 ILS." }] },
  },
};
const NEED = "- Finding the real need: You do not yet know enough to recommend one set.\n  This seller's facts: Most kitchens have 1 sensor per fridge.";
const FIT = [
  "- Fitting the solution: You know enough to recommend.",
  "  This seller's own card: When: You know which sensors they need.",
  "  Do: 1) Name the smallest set that covers every fridge. 2) Ask if installation lead may check the site.",
  "  Example: \"Six sensors and one gateway cover your two kitchens.\"",
  "  Not this: \"Take the premium pack, just in case.\"",
  "  This seller's facts: One gateway covers one site.",
].join("\n");
const VALUE = "- Explaining value: You describe a product or the recommended set.\n  This seller's facts: One spoiled cold room costs 15,000-40,000 ILS.";
const UNDERSTAND_MOVES = "Moves on when: you know enough to recommend one set; if you already do, recommend now.";

const input = (playbook: Playbook, over: Partial<StageInput> = {}): StageInput => ({ ...NO_STAGE_FACTS, playbook, fields: {}, objections: null, agentMessages: 1, ...over });
const block = (playbook: Playbook, over: Partial<StageInput> = {}, done: DoneFlags = NO_DONE, hideCards?: ReadonlySet<"need" | "fit">) =>
  stageBlockV2({ ...input(playbook, over), done, ...(hideCards ? { hideCards } : {}) });
/** Nothing missing for the quote: the questions are done, so the step is Recommend. */
const KNOWN = { business_type: val("Restaurant"), sites: val("2"), _asked_sites: val("1") };

describe("the lines are the ones \"## Sales plays\" printed", () => {
  it("salePlayLines: head line, own card and facts indented; nothing written: empty", () => {
    expect(salePlayLines(EDITED, "need")).toBe(NEED);
    expect(salePlayLines(EDITED, "fit")).toBe(FIT);
    expect(salePlayLines(base, "need")).toBe("");
    expect(salePlayLines(base, "fit")).toBe("");
  });
});

describe("stage block: each card at its step, right after \"Moves on when:\"", () => {
  it("Understand: need, then fit", () => {
    const b = block(EDITED);
    expect(b.block).toContain(`## Stage now: 2 Understand\n`);
    expect(b.block).toContain(`${UNDERSTAND_MOVES}\n${NEED}\n${FIT}\nMissing for the quote:`);
    expect(b.cards).toEqual(["need", "fit"]);
  });
  it("Understand once the price was asked, or once the recommendation was given: no card", () => {
    const asked = block(EDITED, { fields: { [PRICE_ASKED_KEY]: val("yes") } });
    expect(asked.block).toContain("## Stage now: 2 Understand");
    expect(asked.cards).toEqual([]);
    expect(asked.block).not.toContain("Finding the real need");
    const given = block(EDITED, {}, { ...NO_DONE, recommendationGiven: true });
    expect(given.block).toContain("Your recommendation is in the chat");
    expect(given.cards).toEqual([]);
  });
  it("Recommend: fit only (before and after the recommendation was given)", () => {
    for (const done of [NO_DONE, { ...NO_DONE, recommendationGiven: true }]) {
      const b = block(EDITED, { fields: KNOWN }, done);
      expect(b.block).toContain("## Stage now: 3 Recommend");
      expect(b.block).toMatch(new RegExp(`\nMoves on when: the buyer says it sounds right\\. Then, in the same turn: record recommendation_confirmed and make the quote\\.\n${FIT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
      expect(b.cards).toEqual(["fit"]);
    }
  });
  it("other steps: no card", () => {
    expect(block(EDITED, { agentMessages: 0 }).cards).toEqual([]);
    expect(block(EDITED, { fields: KNOWN, quote: "ready" }).cards).toEqual([]);
  });
  it("a flow with Recommend off: both while asking", () => {
    const flow = { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "recommend" ? { on: false } : {}) })) };
    const b = block({ ...EDITED, flow } as unknown as Playbook);
    expect(b.cards).toEqual(["need", "fit"]);
    expect(b.block).toContain(`Moves on when: nothing is missing for a quote, or the questions are used up.\n${NEED}\n${FIT}\n`);
  });
  it("hideCards (already given in the turn): not printed again", () => {
    const b = block(EDITED, {}, NO_DONE, new Set(["need"]));
    expect(b.cards).toEqual(["fit"]);
    expect(b.block).not.toContain("Finding the real need");
    expect(block(EDITED, {}, NO_DONE, new Set(["need", "fit"])).block).toBe(block(base).block);
  });
  it("the company's extra stage questions still go before \"Moves on when:\"; the cards after it", () => {
    const p = { ...EDITED, stages: { understand: { questions: ["Do you have a walk-in cold room?"] } } } as unknown as Playbook;
    const lines = block(p).block.split("\n");
    const moves = lines.indexOf(UNDERSTAND_MOVES);
    expect(lines[moves - 1]).toMatch(/^Also ask, when it fits/);
    expect(lines[moves + 1]).toBe(NEED.split("\n")[0]);
  });
  it("a company that wrote nothing for need or fit: the same block, no cards", () => {
    const valueOnly: Playbook = { ...base, plays: { value: EDITED.plays!.value } };
    for (const over of [{}, { fields: KNOWN }, { fields: { [PRICE_ASKED_KEY]: val("yes") } }] as Partial<StageInput>[]) {
      expect(block(valueOnly, over)).toEqual(block(base, over));
      expect(block(base, over).cards).toEqual([]);
    }
  });
});

describe("stable prompt and per-turn context", () => {
  it("\"## Sales plays\": need and fit are gone; value and the right-size line stay", () => {
    const stable = chatStablePromptV2(EDITED, seller);
    expect(stable).not.toContain("Finding the real need");
    expect(stable).not.toContain("Fitting the solution");
    expect(stable).toContain(`## Sales plays\n${VALUE}\n- Buyer wants more or less than they need: `);
  });
  it("the per-turn context carries the stage block's cards and records them in stageCards", () => {
    const shown = new Set<"need" | "fit">();
    const ctx = turnContextV2(EDITED, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS, stageCards: shown as Set<never> });
    expect(ctx).toContain(`${UNDERSTAND_MOVES}\n${NEED}\n${FIT}\n`);
    expect([...shown]).toEqual(["need", "fit"]);
  });
});

describe("trace: the sale cards given in a stage block (stageCardsOf)", () => {
  const save = (stage: string): TraceCall => ({ name: "update_deal_state", input: {}, outcome: "ok", result: { ok: true }, view: JSON.stringify({ ok: true, stage }) });
  it("from the per-turn context, or from a result's stage; one entry per play", () => {
    const ctx = block(EDITED).block;
    expect(stageCardsOf(ctx, [save(ctx)], EDITED)).toEqual([
      { play: "need", own: false, stepsOffered: [], stepsTaken: [], approvedAnswers: 0, playFacts: 1 },
      { play: "fit", own: true, stepsOffered: [1, 2], stepsTaken: [], approvedAnswers: 0, playFacts: 1 },
    ]);
    expect(stageCardsOf("## Stage now: 3 Recommend", [save(block(EDITED, { fields: KNOWN }).block)], EDITED).map((c) => c.play)).toEqual(["fit"]);
  });
  it("nothing written, or not given: none", () => {
    expect(stageCardsOf(block(base).block, [], base)).toEqual([]);
    expect(stageCardsOf(null, [], EDITED)).toEqual([]);
  });
  it("a call's record never lists them (calls stay as they are, owner 13 Dec 2026); a chat's does", () => {
    const ctx = block(EDITED).block;
    const record = (channel: "chat" | "call") => buildTurnRecord({
      kind: "reply", channel, version: { id: "v-1", number: 1, status: "draft", playbook: EDITED, model: "m" }, promptCode: "x", build: "dev",
      system: ["stable", ctx], tools: [], calls: [save(ctx)],
    }).record.parts.cards.map((c) => c.play);
    expect(record("chat")).toEqual(["need", "fit"]);
    expect(record("call")).toEqual([]);
  });
});

describe("fallback: a flow with no step that prints a card keeps it up front, as before (coordinator, 12 Dec 2026)", () => {
  const flowOf = (off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });
  const withFlow = (off: string[]) => ({ ...EDITED, flow: flowOf(off) }) as unknown as Playbook;
  /** Every stage block a conversation can show, in these states. */
  const blocks = (p: Playbook) => [
    block(p, { agentMessages: 0 }), block(p), block(p, { fields: KNOWN }), block(p, { fields: KNOWN }, { ...NO_DONE, recommendationGiven: true }),
    block(p, {}, { ...NO_DONE, recommendationGiven: true }), block(p, { fields: { [PRICE_ASKED_KEY]: val("yes") } }),
  ];
  it("Understand off: need stays in \"## Sales plays\" (before value); fit moves to Recommend", () => {
    const p = withFlow(["understand"]);
    const stable = chatStablePromptV2(p, seller);
    expect(stable).toContain(`## Sales plays\n${NEED}\n${VALUE}\n- Buyer wants more or less than they need: `);
    expect(stable).not.toContain("Fitting the solution");
    expect(blocks(p).flatMap((b) => b.cards)).not.toContain("need");
    expect(blocks(p).flatMap((b) => b.cards)).toContain("fit");
  });
  it("Understand and Recommend off: both stay in \"## Sales plays\", in the order of before; no stage block prints them", () => {
    const p = withFlow(["understand", "recommend"]);
    expect(chatStablePromptV2(p, seller)).toContain(`## Sales plays\n${NEED}\n${FIT}\n${VALUE}\n- Buyer wants more or less than they need: `);
    for (const b of blocks(p)) {
      expect(b.cards).toEqual([]);
      expect(b.block).not.toContain("Finding the real need");
      expect(b.block).not.toContain("Fitting the solution");
    }
  });
  it("Recommend off: both are printed while asking, none up front", () => {
    const p = withFlow(["recommend"]);
    const stable = chatStablePromptV2(p, seller);
    expect(stable).not.toContain("Finding the real need");
    expect(stable).not.toContain("Fitting the solution");
    expect(block(p).cards).toEqual(["need", "fit"]);
  });
});

describe("questions in one message (owner-approved wording W8, W11, 15 Dec 2026)", () => {
  const W11 = "Also open in this stage, helps the pitch (each at most once, never holding up the next step): ";
  const pitchy = (extra: Partial<Playbook["fields"][number]> = {}): Playbook => ({
    ...base, fields: [...base.fields, { key: "today", label: "How they check fridges today", stage: "optional", ...extra }],
  });
  const linesOf = (b: string) => b.split("\n");

  it("W7: the chat objection method no longer packs it into one question (first sentence only)", () => {
    expect(OBJECTION_METHOD.startsWith("Acknowledge it in one short line, find what is really behind it, answer that from approved information, then check whether it is settled. Pick the step whose \"when\" fits what the buyer just said;")).toBe(true);
    expect(OBJECTION_METHOD).not.toContain("with one question");
  });

  it("W8: the Open step asks an easy question, not one", () => {
    const b = block(base, { agentMessages: 0 }).block;
    expect(b).toContain("This is your first message: who you are, a reaction to what the buyer wrote, and an easy question about how they handle it today. If they already asked for a price or a quote, record price_asked and take the price step its result gives (no easy question then).");
    expect(b).not.toContain("one easy question");
  });

  it("W11: a \"helps the pitch\" question not asked yet is listed in Understand, right after the quote's line", () => {
    const b = linesOf(block(pitchy()).block);
    const at = b.findIndex((l) => l.startsWith("Missing for the quote: "));
    expect(b[at + 1]).toBe(`${W11}How they check fridges today.`);
    // Two: comma list, in the playbook's order.
    const two: Playbook = { ...pitchy(), fields: [...pitchy().fields, { key: "brand", label: "Brand they use", stage: "optional" }] };
    expect(block(two).block).toContain(`${W11}How they check fridges today, Brand they use.`);
  });

  it("W11: no line for the default playbook, once the question was asked or answered, after a price question, or outside the question's step", () => {
    expect(block(base).block).not.toContain(W11);
    expect(block(pitchy(), { fields: { _asked_today: val("1") } }).block).not.toContain(W11);
    expect(block(pitchy(), { fields: { today: val("Paper log") } }).block).not.toContain(W11);
    expect(block(pitchy(), { fields: { [PRICE_ASKED_KEY]: val("yes") } }).block).not.toContain(W11);
    // Open (agentMessages 0) and Recommend (the quote's fields known) are not the question's step.
    expect(block(pitchy(), { agentMessages: 0 }).block).not.toContain(W11);
    expect(block(pitchy(), { fields: KNOWN, agentMessages: 2 }).block).not.toContain(W11);
    // Less that one line, the block is the default playbook's.
    expect(block(pitchy()).block.replace(`\n${W11}How they check fridges today.`, "")).toBe(block(base).block);
  });

  it("W11 and N1: a step whose questions were moved prints N1 only (N1 wins), with the pitch question in it", () => {
    const moved: Playbook = { ...base, fields: [...base.fields.map((f) => (f.key === "sites" ? { ...f, step: "recommend" } : f)), { key: "today", label: "How they check fridges today", stage: "optional" }] } as Playbook;
    const b = block(moved).block;
    expect(b).toContain("To find out in this stage: not asked yet: Business type, How they check fridges today.");
    expect(b).not.toContain(W11);
    // The pitch question moved into Recommend: N1 there, never W11.
    const toRecommend = { ...base, fields: [...base.fields, { key: "today", label: "How they check fridges today", stage: "optional", step: "recommend" }] } as Playbook;
    for (const over of [{}, { fields: KNOWN, agentMessages: 2 }]) expect(block(toRecommend, over).block).not.toContain(W11);
  });
});
