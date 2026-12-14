/**
 * Steps manager WP4, "a question belongs to a step" (owner, 14 Dec 2026). Pure, scripted only.
 *
 * - The resolver (lib/agent/step-content.ts fieldStepOf): absent or unknown homes are the default (Understand); an
 *   order-form field lives in the Order form step; a moved question in its new step.
 * - The chat stage block (lib/agent/v2/stage.ts): a step whose questions differ from the default homes prints N1 (the
 *   owner's exact wording) instead of "Missing for the quote"; the Quote step keeps "Missing for the quote" and asks a
 *   needed fact whose step is off; a playbook with every question at home prints today's lines.
 * - The count (lib/agent/core/stage.ts): with `stepQuestions` (chat), Understand counts only its own questions and
 *   ends when they are done; without it (calls), the stage is exactly today's for any stored home.
 * - The flow check's notes about questions; the step editor's list (flow-view stepBoard).
 * - The save (lib/agent/playbook-save.ts buildDraftQuestions): round trips, refusals, defaults store nothing, the home
 *   kept through the other writers.
 */
import { describe, expect, it } from "vitest";
import type { DealFieldValue, Playbook, PlaybookField } from "@/db/schema";
import { deriveStage, NO_STAGE_FACTS, type StageInput } from "@/lib/agent/core/stage";
import { PRICE_ASKED_KEY } from "@/lib/agent/core/facts";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { NO_DONE, stageBlockV2 } from "@/lib/agent/v2/stage";
import {
  defaultFieldStep, fieldStepOf, movedFields, questionNotes, questionSteps, stepContent, stepHomesDiffer, stepOpenQuestions, stepQuestionsAsked,
} from "@/lib/agent/step-content";
import { flowNotesByStep, flowStepEditor, flowStored, flowView, stepBoard } from "@/lib/agent/flow-view";
import { buildDraftQuestions, QUESTION_SAVE_MESSAGES, readStepQuestionChange, resetStepsDraft, type StepQuestionChange } from "@/lib/agent/playbook-save";
import { DEFAULT_FLOW, resolveFlow, type StoredFlow } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { stepOf } from "@/lib/trace/build";
import { checkContextOf, stepLimit } from "@/lib/flow-test/checks";
import { diffVersions } from "@/lib/agent/version-diff";

const val = (value: string): DealFieldValue => ({ value, provenance: "buyer", updatedAt: "2026-12-01T00:00:00Z" });
const base = defaultPlaybook("Polar", 500);
const BUDGET: PlaybookField = { key: "budget", label: "Budget", stage: "optional" };
/** Every question at home (no `step`): today's playbook plus a pitch question. */
const HOME: Playbook = { ...base, fields: [...base.fields, BUDGET] };
/** "Number of sites" (needed for the quote) and "Budget" (helps the pitch) moved from Understand to Recommend. */
const MOVED: Playbook = { ...HOME, fields: HOME.fields.map((f) => (f.key === "sites" || f.key === "budget" ? { ...f, step: "recommend" } : f)) };
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) }) as unknown as StoredFlow;
const strip = (p: Playbook): Playbook => ({ ...p, fields: p.fields.map(({ step: _s, ...f }) => { void _s; return f; }) });

const input = (playbook: Playbook & { flow?: unknown }, over: Partial<StageInput> = {}): StageInput => ({ ...NO_STAGE_FACTS, playbook, fields: {}, objections: null, agentMessages: 1, ...over });
const block = (playbook: Playbook & { flow?: unknown }, over: Partial<StageInput> = {}) => stageBlockV2({ ...input(playbook, over), done: NO_DONE }).block;
const lines = (b: string, re: RegExp) => b.split("\n").filter((l) => re.test(l));
const N1 = /^To find out in this stage: /;
const MISSING = /^Missing for the quote: /;

describe("the resolver: a question's home step", () => {
  const flow = DEFAULT_FLOW;
  it("default homes: every chat question in Understand, order-form fields in Order form; nothing differs", () => {
    expect(questionSteps(flow).map((s) => s.id)).toEqual(["open", "understand", "recommend"]);
    expect(defaultFieldStep(flow)).toBe("understand");
    expect(HOME.fields.map((f) => fieldStepOf(f, flow))).toEqual(["understand", "understand", "order_form", "understand"]);
    for (const id of SALES_STAGE_IDS) expect(stepHomesDiffer(HOME.fields, flow, id)).toBe(false);
    expect(movedFields(HOME.fields, flow)).toEqual([]);
  });
  it("a moved question lives in its step; Understand and that step differ, the others do not", () => {
    expect(MOVED.fields.map((f) => fieldStepOf(f, flow))).toEqual(["understand", "recommend", "order_form", "recommend"]);
    expect(SALES_STAGE_IDS.filter((id) => stepHomesDiffer(MOVED.fields, flow, id))).toEqual(["understand", "recommend"]);
    expect(stepContent(MOVED, flow, "recommend")!.questions.fields.map((f) => f.label)).toEqual(["Number of sites", "Budget"]);
    expect(stepContent(MOVED, flow, "understand")!.questions.fields.map((f) => f.label)).toEqual(["Business type"]);
  });
  it("a home that is not a step before the quote, the default home itself, or an order-form field's home count as the default", () => {
    const odd = { ...HOME, fields: [
      { ...HOME.fields[0], step: "quote_close" }, { ...HOME.fields[1], step: "understand" }, { ...HOME.fields[2], step: "recommend" }, { ...HOME.fields[3], step: "nope" },
    ] };
    expect(odd.fields.map((f) => fieldStepOf(f, flow))).toEqual(["understand", "understand", "order_form", "understand"]);
    for (const id of SALES_STAGE_IDS) expect(stepHomesDiffer(odd.fields, flow, id)).toBe(false);
  });
  it("a step's open questions: needed for the quote until asked twice; helps the pitch until asked once", () => {
    const deal = { _asked_sites: val("1"), _asked_budget: val("1") };
    expect(stepOpenQuestions(MOVED.fields, flow, "recommend", deal)).toEqual({ notAsked: [], askedOnce: ["Number of sites"] });
    expect(stepOpenQuestions(MOVED.fields, flow, "recommend", { ...deal, _asked_sites: val("2") })).toEqual({ notAsked: [], askedOnce: [] });
    expect(stepOpenQuestions(MOVED.fields, flow, "recommend", {})).toEqual({ notAsked: ["Number of sites", "Budget"], askedOnce: [] });
    // Its own asks; with nothing open the step's number is reached.
    expect(stepQuestionsAsked(MOVED.fields, flow, "understand", { _asked_sites: val("1") }, 3)).toBe(0);
    expect(stepQuestionsAsked(MOVED.fields, flow, "understand", { _asked_business_type: val("1"), business_type: val("Cafe") }, 3)).toBe(3);
  });
});

describe("the chat stage block: N1 in a step whose questions moved", () => {
  it("every question at home: today's lines, no N1, in every step before the quote", () => {
    for (const over of [{ agentMessages: 0 }, {}, { fields: { business_type: val("Cafe"), _asked_business_type: val("1"), _asked_sites: val("1"), _asked_budget: val("1") } }]) {
      const b = block(HOME, over);
      expect(lines(b, N1)).toEqual([]);
      expect(lines(b, MISSING).length).toBe(1);
    }
  });
  it("Understand prints only its own open questions (N1), not the quote's list", () => {
    const b = block(MOVED);
    expect(b).toContain("## Stage now: 2 Understand");
    expect(lines(b, N1)).toEqual(["To find out in this stage: not asked yet: Business type."]);
    expect(lines(b, MISSING)).toEqual([]);
  });
  it("asked once: the second group, in the owner's words", () => {
    const once = block(MOVED, { fields: { _asked_business_type: val("1") } });
    expect(lines(once, N1)).toEqual(["To find out in this stage: asked once (one more ask, in other words): Business type."]);
    // An ask of a question of another step does not use Understand's questions.
    expect(block({ ...MOVED, questionBudget: 2 }, { fields: { _asked_sites: val("1"), _asked_budget: val("1") }, agentMessages: 3 })).toContain("## Stage now: 2 Understand");
  });
  it("Understand ends when its own questions are done; Recommend lists the moved ones", () => {
    const fields = { business_type: val("Cafe"), _asked_business_type: val("1") };
    const b = block(MOVED, { fields, agentMessages: 2 });
    expect(b).toContain("## Stage now: 3 Recommend");
    expect(lines(b, N1)).toEqual(["To find out in this stage: not asked yet: Number of sites, Budget."]);
    // Without the move, one ask of three: still Understand (today).
    expect(block(HOME, { fields, agentMessages: 2 })).toContain("## Stage now: 2 Understand");
  });
  it("\"nothing\" when a moved step has no open question", () => {
    const fields = { business_type: val("Cafe"), _asked_business_type: val("1"), _asked_sites: val("2"), _asked_budget: val("1") };
    expect(lines(block(MOVED, { fields, agentMessages: 3 }), N1)).toEqual(["To find out in this stage: nothing."]);
  });
  it("a price question: the quote's list again (the price step gathers what the quote needs)", () => {
    const b = block(MOVED, { fields: { [PRICE_ASKED_KEY]: val("yes") } });
    expect(lines(b, N1)).toEqual([]);
    expect(lines(b, MISSING)).toEqual(["Missing for the quote: not asked yet: Business type, Number of sites."]);
  });
  it("the Quote step keeps \"Missing for the quote\" and asks a needed fact whose step is off", () => {
    const off = { ...MOVED, flow: flowOff("recommend") };
    const fields = { business_type: val("Cafe"), _asked_business_type: val("1") };
    const b = block(off, { fields, agentMessages: 2 });
    expect(b).toContain("## Stage now: 3 Quote and close");
    expect(lines(b, MISSING)).toEqual(["Missing for the quote: not asked yet: Number of sites."]);
    expect(lines(b, N1)).toEqual([]);
  });
  it("the trace's step record carries the step's open questions only for a moved step", () => {
    expect(stepOf({ ...input(MOVED), stepQuestions: true })!.questions).toEqual({ notAsked: ["Business type"], askedOnce: [] });
    expect(stepOf({ ...input(HOME), stepQuestions: true })).not.toHaveProperty("questions");
    expect(stepOf(input(MOVED))).not.toHaveProperty("questions");
  });
});

describe("calls: the stage is today's for any stored home (no stepQuestions)", () => {
  const states: Partial<StageInput>[] = [
    { agentMessages: 0 }, {}, { fields: { business_type: val("Cafe"), _asked_business_type: val("1") }, agentMessages: 2 },
    { fields: { business_type: val("Cafe"), _asked_business_type: val("2"), _asked_sites: val("1") }, agentMessages: 4 },
    { fields: { [PRICE_ASKED_KEY]: val("yes") } }, { fields: { business_type: val("Cafe"), sites: val("2"), _asked_sites: val("1") }, agentMessages: 3 },
  ];
  it("deriveStage without the chat flag: the moved playbook reads exactly as the same playbook with no homes", () => {
    for (const flow of [undefined, flowOff("recommend"), flowOff("understand"), flowOff("understand", "recommend")]) {
      for (const s of states) {
        const moved = deriveStage(input({ ...MOVED, flow } as Playbook, s));
        expect(moved).toEqual(deriveStage(input({ ...strip(MOVED), flow } as Playbook, s)));
      }
    }
  });
  it("with every question at home the chat flag changes nothing", () => {
    for (const s of states) expect(deriveStage({ ...input(HOME, s), stepQuestions: true })).toEqual(deriveStage(input(HOME, s)));
  });
});

describe("the flow check's notes about questions", () => {
  it("a needed fact whose step is off: the Quote step asks it; a pitch question in a step that is off is not asked", () => {
    expect(questionNotes(MOVED.fields, resolveFlow(flowOff("recommend")))).toEqual([
      { step: "recommend", key: "sites", label: "Number of sites", kind: "quote_at_quote" },
      { step: "recommend", key: "budget", label: "Budget", kind: "pitch_not_asked" },
    ]);
    expect(questionNotes(MOVED.fields, DEFAULT_FLOW)).toEqual([]);
    const notes = flowNotesByStep({ ...MOVED, flow: flowOff("recommend") }, { questions: true }).filter((n) => n.step === "recommend").map((n) => n.text);
    expect(notes).toEqual([
      "Prices open when the questions are done, or when the buyer asks.",
      "'Number of sites' is needed for the quote and its step is off. The agent will ask it at the quote.",
      "'Budget' is in a step that is off, so it will not be asked.",
    ]);
    // Without the screen's option (WP2's callers): the flow check's notes only.
    expect(flowNotesByStep({ ...MOVED, flow: flowOff("recommend") }).map((n) => n.text)).toEqual(["Prices open when the questions are done, or when the buyer asks."]);
  });
});

describe("the notes, one per line (UX review)", () => {
  it("a question that will not be asked is a warning; asked at the quote and the prices note are quiet info lines", () => {
    const notes = flowNotesByStep({ ...MOVED, flow: flowOff("recommend") }, { questions: true }).filter((n) => n.step === "recommend");
    expect(notes.map((n) => [n.tone, n.question])).toEqual([["info", false], ["info", true], ["warn", true]]);
  });
  it("the step editor: the notes about questions sit with \"What to find out\", the flow's own notes under the title", () => {
    const e = flowStepEditor({ ...MOVED, flow: flowOff("recommend") } as Playbook, "recommend");
    expect(e.notes.map((n) => n.text)).toEqual(["Prices open when the questions are done, or when the buyer asks."]);
    expect(e.questionNotes.map((n) => [n.tone, n.text])).toEqual([
      ["info", "'Number of sites' is needed for the quote and its step is off. The agent will ask it at the quote."],
      ["warn", "'Budget' is in a step that is off, so it will not be asked."],
    ]);
  });
  it("a step that is off still shows its number of questions, muted (only with questions in steps)", () => {
    const off = flowView({ ...MOVED, flow: flowOff("recommend") } as Playbook, { questionsInSteps: true });
    expect(off.steps.find((s) => s.id === "recommend")!.belongs).toEqual([{ to: "step", text: "2 questions", muted: true }]);
    // A step that is off with no question shows nothing; with the switch off, WP3's data (nothing for a step that is off).
    expect(flowView({ ...HOME, flow: flowOff("recommend") } as Playbook, { questionsInSteps: true }).steps.find((s) => s.id === "recommend")!.belongs).toEqual([]);
    expect(flowView({ ...MOVED, flow: flowOff("recommend") } as Playbook).steps.find((s) => s.id === "recommend")!.belongs).toEqual([]);
  });
});

describe("\"Back to the standard flow\" also puts every question back in its default step", () => {
  it("a moved question counts as stored; the reset removes every stored step, the flow, the texts and the budget", () => {
    expect([flowStored(HOME), flowStored(MOVED), flowStored({ ...HOME, fields: HOME.fields.map((f) => ({ ...f, step: "understand" })) })]).toEqual([false, true, false]);
    const draft = { ...MOVED, flow: flowOff("recommend"), stages: { recommend: { title: "Suggest" } }, questionBudget: 4 };
    const r = resetStepsDraft(draft)!;
    expect(r).toEqual(strip(HOME));
    expect(r.fields.some((f) => "step" in f)).toBe(false);
    expect(flowStored(r)).toBe(false);
    // Only moved questions: the reset still writes; nothing stored: nothing to write.
    expect(resetStepsDraft(MOVED)).toEqual(strip(HOME));
    expect(resetStepsDraft(HOME)).toBeNull();
  });
});

describe("the screen's data", () => {
  it("the step editor's list: facts then extra questions, with their places and the steps a question can move to", () => {
    const p = { ...MOVED, stages: { recommend: { questions: ["Who else decides?"] } } };
    const b = stepBoard(p, "recommend")!;
    expect(b.form).toBe(false);
    expect(b.items.map((q) => [q.label, q.need, q.pos, q.of, q.at])).toEqual([
      ["Number of sites", "quote", 0, 2, "field.1"], ["Budget", "pitch", 1, 2, "field.3"], ["Who else decides?", "extra", 0, 1, "stages.recommend.questions.0"],
    ]);
    expect(b.targets.map((s) => s.id)).toEqual(["open", "understand"]);
    expect(stepBoard(p, "order_form")).toMatchObject({ form: true, items: [{ label: "Decision maker", need: "form" }], targets: [] });
    expect(stepBoard(p, "quote_close")).toBeNull();
    expect(stepBoard(p, "after")).toBeNull();
    expect(flowStepEditor(p, "recommend").board?.items.length).toBe(3);
  });
  it("the list rows' quiet line: \"N questions\" per step with questions (only with questions in steps)", () => {
    const p = { ...MOVED, stages: { recommend: { questions: ["Who else decides?"] } } };
    const on = flowView(p, { questionsInSteps: true });
    expect(on.steps.find((s) => s.id === "recommend")!.belongs[0]).toEqual({ to: "step", text: "3 questions" });
    expect(on.steps.find((s) => s.id === "understand")!.belongs[0]).toEqual({ to: "step", text: "1 question" });
    expect(on.steps.find((s) => s.id === "open")!.belongs.some((b) => b.to === "step")).toBe(false);
    // Off: WP3's screen data exactly (Understand's link to What it asks).
    expect(flowView(HOME)).toEqual(flowView(strip(HOME)));
    expect(flowView(HOME).steps.find((s) => s.id === "understand")!.belongs[0]).toEqual({ to: "asks", text: "3 questions" });
  });
  it("readers: flow test's step limit and Compare", () => {
    const ctx = checkContextOf(MOVED, { publishedCatalogVersionId: null, activeItemIds: [], livePriceListIds: [], taxRateBp: 0, factStatements: [] });
    expect(ctx.steps.map((s) => s.questions)).toEqual([undefined, 1, 2, undefined, undefined, undefined]);
    expect(checkContextOf(HOME, { publishedCatalogVersionId: null, activeItemIds: [], livePriceListIds: [], taxRateBp: 0, factStatements: [] }).steps.every((s) => !("questions" in s))).toBe(true);
    expect(stepLimit("recommend", ctx, 2)).toBe(4);
    expect(stepLimit("recommend", ctx, 3)).toBe(5);
    expect(stepLimit("understand", ctx, 1)).toBe(ctx.questionBudget + 2);
    const rows = diffVersions({ playbook: HOME } as never, { playbook: MOVED } as never, { platformDetails: false, voiceModel: { before: "m", after: "m" } }).filter((r) => r.item.endsWith("· Step"));
    expect(rows.map((r) => r.item)).toEqual(["Number of sites · Step", "Budget · Step"]);
  });
});

describe("the save: a step's questions (buildDraftQuestions)", () => {
  const ok = (current: Playbook & Record<string, unknown>, change: StepQuestionChange) => {
    const r = buildDraftQuestions(current, change);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r;
  };
  it("move to another step stores the home; moving back stores nothing; the rest stays as stored", () => {
    const moved = ok(HOME, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
    expect(moved.changed).toBe(true);
    expect(moved.value.fields).toEqual(HOME.fields.map((f) => (f.key === "sites" ? { ...f, step: "recommend" } : f)));
    const back = ok(moved.value, { op: "move", step: "recommend", ref: { field: "sites" }, to: "understand" });
    expect(back.value).toEqual(HOME);
  });
  it("defaults store nothing: a question added to Understand has no home; a move to its own step changes nothing", () => {
    const added = ok(HOME, { op: "add", step: "understand", item: { label: "Fridges", need: "quote", example: "How many fridges?" } });
    expect(added.value.fields.at(-1)).toEqual({ key: "fridges", label: "Fridges", stage: "before_quote", example: "How many fridges?" });
    expect(ok(HOME, { op: "move", step: "understand", ref: { field: "sites" }, to: "understand" }).changed).toBe(false);
  });
  it("add to another step, edit (also to and from an extra question), remove, reorder within the step", () => {
    const a = ok(HOME, { op: "add", step: "recommend", item: { label: "Timeline", need: "pitch" } });
    expect(a.value.fields.at(-1)).toEqual({ key: "timeline", label: "Timeline", stage: "optional", step: "recommend" });
    const x = ok(a.value, { op: "add", step: "recommend", item: { label: "Who else decides?", need: "extra" } });
    expect((x.value as { stages?: unknown }).stages).toEqual({ recommend: { questions: ["Who else decides?"] } });
    const e = ok(x.value, { op: "edit", step: "recommend", ref: { field: "timeline" }, item: { label: "Timing", need: "quote", example: "When?" } });
    expect(e.value.fields.at(-1)).toEqual({ key: "timeline", label: "Timing", stage: "before_quote", example: "When?", step: "recommend" });
    const toExtra = ok(e.value, { op: "edit", step: "recommend", ref: { field: "timeline" }, item: { label: "Timing", need: "extra" } });
    expect(toExtra.value.fields.some((f) => f.key === "timeline")).toBe(false);
    expect((toExtra.value as { stages?: unknown }).stages).toEqual({ recommend: { questions: ["Who else decides?", "Timing"] } });
    const order = ok(toExtra.value, { op: "order", step: "recommend", ref: { extra: 1 }, to: 0 });
    expect((order.value as { stages?: unknown }).stages).toEqual({ recommend: { questions: ["Timing", "Who else decides?"] } });
    const fromExtra = ok(order.value, { op: "edit", step: "recommend", ref: { extra: 0 }, item: { label: "Timing", need: "pitch" } });
    expect(fromExtra.value.fields.at(-1)).toMatchObject({ label: "Timing", stage: "optional", step: "recommend" });
    const removed = ok(fromExtra.value, { op: "remove", step: "recommend", ref: { extra: 0 } });
    expect((removed.value as { stages?: unknown }).stages).toBeUndefined();
    // Reorder Understand's own questions: only their places among the fields change.
    const r = ok(HOME, { op: "order", step: "understand", ref: { field: "budget" }, to: 0 });
    expect(r.value.fields.map((f) => f.key)).toEqual(["budget", "business_type", "decision_maker", "sites"]);
  });
  it("refusals: not a step before the quote, an order-form field outside its step, unknown rows, a sixth extra question, the field rules", () => {
    const err = (change: StepQuestionChange, current: Playbook & Record<string, unknown> = HOME) => {
      const r = buildDraftQuestions(current, change);
      return r.ok ? null : r.errors;
    };
    expect(err({ op: "add", step: "quote_close", item: { label: "X", need: "quote" } })).toEqual({ form: QUESTION_SAVE_MESSAGES.notQuestionStep });
    expect(err({ op: "move", step: "understand", ref: { field: "sites" }, to: "quote_close" })).toEqual({ form: QUESTION_SAVE_MESSAGES.notQuestionStep });
    expect(err({ op: "add", step: "order_form", item: { label: "X", need: "quote" } })).toEqual({ form: QUESTION_SAVE_MESSAGES.formOnly });
    expect(err({ op: "move", step: "order_form", ref: { field: "decision_maker" }, to: "understand" })).toEqual({ form: QUESTION_SAVE_MESSAGES.formOnly });
    expect(err({ op: "remove", step: "recommend", ref: { field: "sites" } })).toEqual({ form: QUESTION_SAVE_MESSAGES.notFound });
    expect(err({ op: "order", step: "understand", ref: { field: "sites" }, to: 9 })).toEqual({ form: QUESTION_SAVE_MESSAGES.notFound });
    const five = { ...HOME, stages: { recommend: { questions: ["a", "b", "c", "d", "e"] } } };
    expect(err({ op: "add", step: "recommend", item: { label: "f", need: "extra" } }, five)).toEqual({ "stages.recommend.questions": "At most 5 questions." });
    expect(err({ op: "add", step: "understand", item: { label: "Number of sites", need: "quote" } })).toEqual({ "field.4.label": "\"Number of sites\" appears twice." });
    expect(err({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" }, { ...HOME, flow: { v: 1, steps: [] } })).toEqual({ flow: "This flow could not be read. Start again from the standard flow." });
  });
  it("the order-form fields: add and edit in the Order form step only", () => {
    const r = ok(HOME, { op: "add", step: "order_form", item: { label: "VAT number", need: "form" } });
    expect(r.value.fields.at(-1)).toEqual({ key: "vat_number", label: "VAT number", stage: "before_order_form" });
  });
  it("notes come back with the save (never stopping it)", () => {
    const r = ok({ ...HOME, flow: flowOff("recommend") } as Playbook & Record<string, unknown>, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
    expect(r.questionNotes).toEqual([{ step: "recommend", key: "sites", label: "Number of sites", kind: "quote_at_quote" }]);
  });
  it("reads the browser's change strictly", () => {
    expect(readStepQuestionChange({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" })).toEqual({ op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
    expect(readStepQuestionChange({ op: "move", step: "nope", ref: { field: "sites" }, to: "recommend" })).toBeNull();
    expect(readStepQuestionChange({ op: "add", step: "understand", item: { label: "x", need: "secret" } })).toBeNull();
    expect(readStepQuestionChange({ op: "drop", step: "understand" })).toBeNull();
  });
});
