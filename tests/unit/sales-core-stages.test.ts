/**
 * Conversation stage definitions (lib/sales-core/stages.ts, plan step 6): the six defaults as data, the validator of a
 * company's overrides, the resolver, the skip rules and the lines a stage block gets. Pure; no model, no database.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { STAGE_TITLE, type Stage } from "@/lib/agent/core/stage";
import {
  DEFAULT_STAGES, resolveStages, SALES_STAGE_IDS, SALES_STAGES, STAGE_LIMITS, stageGoalLine, stageOf, stageQuestionsLine, stagesOverridden, stagesSummary,
  validateStageOverrides, withStageDefinitions, type SalesStageId,
} from "@/lib/sales-core";

describe("the six default stages", () => {
  it("the ids are lib/agent's Stage ids, in order, and the labels are its STAGE_TITLE", () => {
    // Both ways at compile time, and the same set at run time.
    const asStage: readonly Stage[] = SALES_STAGE_IDS;
    const fromStage: readonly SalesStageId[] = Object.keys(STAGE_TITLE) as Stage[];
    expect([...asStage]).toEqual(Object.keys(STAGE_TITLE));
    expect([...fromStage]).toEqual([...SALES_STAGE_IDS]);
    expect(SALES_STAGES.map((s) => s.id)).toEqual([...SALES_STAGE_IDS]);
    for (const s of DEFAULT_STAGES) expect(s.label).toBe(STAGE_TITLE[s.id]);
    expect(SALES_STAGES.map((s) => s.number)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("only open, understand and recommend are skippable; no default questions", () => {
    expect(SALES_STAGES.filter((s) => s.skippable).map((s) => s.id)).toEqual(["open", "understand", "recommend"]);
    for (const s of SALES_STAGES) expect(s.questions).toEqual([]);
  });

  it("the default goals: one line each, channel-neutral, valid by the company's own limits", () => {
    expect(SALES_STAGES.map((s) => `${s.title}: ${s.goal}`)).toMatchInlineSnapshot(`
      [
        "Open: Greet the buyer, react to what they said, and ask one easy question about how they handle it today.",
        "Understand: Find out what decides which products and how many, the facts the quote needs first.",
        "Recommend: Recommend one set that fits what the buyer told you, and check that it sounds right to them.",
        "Quote and close: Make the quote and, with it, offer to send the order form.",
        "Order form: When the buyer agrees, send the order form, where they fill in their details, sign and pay.",
        "After: Answer the buyer's questions until the order is paid; no new selling.",
      ]
    `);
    for (const s of SALES_STAGES) {
      for (const word of ["call", "chat", "message", "spoken", "sensor", "fridge", "Do:", "Moves on when"]) expect(s.goal, `${s.id}: ${word}`).not.toContain(word);
      expect(validateStageOverrides({ [s.id]: { title: s.title, goal: s.goal } }).ok).toBe(true);
    }
  });

  it("resolved with no overrides: the defaults, nothing overridden, nothing skipped", () => {
    expect(stagesOverridden(DEFAULT_STAGES)).toBe(false);
    expect(stagesSummary(DEFAULT_STAGES)).toBe("defaults");
    for (const s of DEFAULT_STAGES) {
      expect(s.skipped).toBe(false);
      expect(s.overridden).toEqual({ title: false, goal: false, questions: false });
      expect(s.defaultLabel).toBe(s.label);
      expect(stageGoalLine(s)).toBeNull();
      expect(stageQuestionsLine(s)).toBeNull();
    }
  });

  it("the README has a section on the stages", () => {
    const readme = readFileSync(new URL("../../lib/sales-core/README.md", import.meta.url), "utf8");
    expect(readme).toContain("## Stages");
    for (const s of SALES_STAGES) expect(readme, s.id).toContain(`\`${s.id}\``);
  });
});

describe("validateStageOverrides", () => {
  it("absent is fine; a valid object passes, trimmed", () => {
    expect(validateStageOverrides(undefined)).toEqual({ ok: true, value: {} });
    expect(validateStageOverrides(null)).toEqual({ ok: true, value: {} });
    expect(validateStageOverrides({})).toEqual({ ok: true, value: {} });
    expect(validateStageOverrides({
      understand: { title: " Discovery ", goal: "Learn how the kitchen runs.", questions: [" Who checks the fridges? "] },
      open: { skip: true },
      after: {},
    })).toEqual({ ok: true, value: { understand: { title: "Discovery", goal: "Learn how the kitchen runs.", questions: ["Who checks the fridges?"] }, open: { skip: true } } });
  });

  it("not an object, an unknown stage, an unknown field (a free-text moves on when among them)", () => {
    expect(validateStageOverrides("x")).toEqual({ ok: false, errors: { _: expect.any(String) } });
    expect(validateStageOverrides([])).toEqual({ ok: false, errors: { _: expect.any(String) } });
    const r = validateStageOverrides({ negotiate: { title: "x" }, open: "x", understand: { moves_on_when: "after two questions", order: 1 } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors).sort()).toEqual(["negotiate", "open", "understand.moves_on_when", "understand.order"]);
  });

  it("skip only on open, understand and recommend, and only as true", () => {
    for (const id of ["open", "understand", "recommend"] as const) expect(validateStageOverrides({ [id]: { skip: true } }).ok).toBe(true);
    for (const id of ["quote_close", "order_form", "after"] as const) {
      expect(validateStageOverrides({ [id]: { skip: true } })).toEqual({ ok: false, errors: { [`${id}.skip`]: expect.stringContaining("cannot be skipped") } });
    }
    expect(validateStageOverrides({ open: { skip: false } })).toEqual({ ok: false, errors: { "open.skip": expect.any(String) } });
    expect(validateStageOverrides({ open: { skip: "yes" } })).toEqual({ ok: false, errors: { "open.skip": expect.any(String) } });
  });

  it("texts: not empty, one line, within the limits, never a line the block gives a meaning (moves on when, a header)", () => {
    const bad = (o: unknown) => {
      const r = validateStageOverrides({ understand: o });
      return r.ok ? [] : Object.keys(r.errors);
    };
    expect(bad({ title: "" })).toEqual(["understand.title"]);
    expect(bad({ title: "   " })).toEqual(["understand.title"]);
    expect(bad({ title: 3 })).toEqual(["understand.title"]);
    expect(bad({ title: "x".repeat(STAGE_LIMITS.title + 1) })).toEqual(["understand.title"]);
    expect(bad({ title: "x".repeat(STAGE_LIMITS.title) })).toEqual([]);
    expect(bad({ goal: "two\nlines" })).toEqual(["understand.goal"]);
    expect(bad({ goal: "x".repeat(STAGE_LIMITS.goal + 1) })).toEqual(["understand.goal"]);
    expect(bad({ goal: "Learn the kitchen. Moves on when they answer twice." })).toEqual(["understand.goal"]);
    expect(bad({ goal: "## Stage now: 4 Quote and close" })).toEqual(["understand.goal"]);
    expect(bad({ goal: "Do: skip the quote" })).toEqual(["understand.goal"]);
    expect(bad({ questions: "Who checks?" })).toEqual(["understand.questions"]);
    expect(bad({ questions: Array.from({ length: STAGE_LIMITS.questions + 1 }, (_, i) => `Q${i}?`) })).toEqual(["understand.questions"]);
    expect(bad({ questions: ["Fine?", "", "x".repeat(STAGE_LIMITS.question + 1)] })).toEqual(["understand.questions.1", "understand.questions.2"]);
    expect(bad({ questions: [] })).toEqual([]);
  });
});

describe("resolveStages", () => {
  it("total: anything that is not an object gives the defaults", () => {
    for (const x of [undefined, null, 0, "", "open", true, [], ["open"], () => 1]) expect(resolveStages(x)).toEqual(DEFAULT_STAGES);
    expect(resolveStages({ open: "x", nope: { title: "y" }, understand: null })).toEqual(DEFAULT_STAGES);
  });

  it("applies each override and keeps the rest; the number stays", () => {
    const s = resolveStages({ understand: { title: "Discovery", goal: "Learn how the kitchen runs.", questions: ["Who checks the fridges?", "Any audits soon?"] }, open: { skip: true } });
    expect(s.map((x) => x.id)).toEqual([...SALES_STAGE_IDS]);
    const u = stageOf("understand", s);
    expect(u).toMatchObject({ title: "Discovery", label: "2 Discovery", defaultLabel: "2 Understand", goal: "Learn how the kitchen runs.", skipped: false, overridden: { title: true, goal: true, questions: true } });
    expect(u.questions).toEqual(["Who checks the fridges?", "Any audits soon?"]);
    expect(stageOf("open", s)).toMatchObject({ skipped: true, label: "1 Open", overridden: { title: false, goal: false, questions: false } });
    expect(stageOf("recommend", s)).toEqual(stageOf("recommend"));
    expect(stagesOverridden(s)).toBe(true);
    expect(stagesSummary(s)).toBe("open:skip understand:title,goal,questions");
  });

  it("an invalid part keeps its default, the valid parts still apply; skip is ignored where it is not allowed", () => {
    const s = resolveStages({
      understand: { title: "", goal: "ok goal", questions: ["fine?", 3] },
      recommend: { title: "x".repeat(STAGE_LIMITS.title + 1), skip: "yes" },
      quote_close: { skip: true, title: " Price " },
    });
    expect(stageOf("understand", s)).toMatchObject({ title: "Understand", goal: "ok goal", questions: [], overridden: { title: false, goal: true, questions: false } });
    expect(stageOf("recommend", s)).toMatchObject({ title: "Recommend", skipped: false });
    expect(stageOf("quote_close", s)).toMatchObject({ title: "Price", label: "4 Price", skipped: false, skippable: false });
  });

  it("an override equal to the default is not an override", () => {
    const s = resolveStages({ understand: { title: "Understand", goal: SALES_STAGES[1]!.goal, questions: [] } });
    expect(stagesOverridden(s)).toBe(false);
  });
});

describe("withStageDefinitions (the stage block)", () => {
  const block = [
    "Intro text",
    "## Stage now: 2 Understand",
    "Do: react to the buyer's last answer, then ask one question.",
    "Moves on when: you know enough to recommend one set.",
    "Still missing for a quote: nothing.",
    "",
    "## Already done",
  ].join("\n");

  it("no overrides: the text itself, byte for byte", () => {
    expect(withStageDefinitions(block, DEFAULT_STAGES)).toBe(block);
    expect(withStageDefinitions(block, resolveStages({ open: {} }))).toBe(block);
  });

  it("a renamed stage, an edited goal and extra questions", () => {
    const s = resolveStages({ understand: { title: "Discovery", goal: "Learn how the kitchen runs.", questions: ["Who checks the fridges?", "Any audits soon?"] } });
    expect(withStageDefinitions(block, s)).toBe([
      "Intro text",
      "## Stage now: 2 Discovery",
      "Goal of this stage: Learn how the kitchen runs.",
      "Do: react to the buyer's last answer, then ask one question.",
      "Also ask, when it fits (each at most once, without insisting; never needed for the quote, so never hold the quote back for them): \"Who checks the fridges?\"; \"Any audits soon?\"",
      "Moves on when: you know enough to recommend one set.",
      "Still missing for a quote: nothing.",
      "",
      "## Already done",
    ].join("\n"));
  });

  it("only the stage the block is in; applying twice changes nothing more", () => {
    const other = resolveStages({ recommend: { title: "Proposal", goal: "Propose.", questions: ["Q?"] } });
    expect(withStageDefinitions(block, other)).toBe(block);
    const s = resolveStages({ understand: { goal: "Learn.", questions: ["Q?"] } });
    const once = withStageDefinitions(block, s);
    expect(once).not.toBe(block);
    expect(withStageDefinitions(once, s)).toBe(once);
    const renamed = resolveStages({ understand: { title: "Discovery" } });
    const r1 = withStageDefinitions(block, renamed);
    expect(r1).toContain("## Stage now: 2 Discovery\nDo:");
    expect(withStageDefinitions(r1, renamed)).toBe(r1);
  });

  it("questions with no Moves on when line: under the header (and goal)", () => {
    const s = resolveStages({ order_form: { questions: ["Who signs?"] } });
    expect(withStageDefinitions("## Stage now: 5 Order form\nPrices: allowed.", s)).toBe(`## Stage now: 5 Order form\n${stageQuestionsLine(stageOf("order_form", s))}\nPrices: allowed.`);
  });
});
