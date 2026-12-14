/**
 * Steps manager WP2, pure parts: buildDraftSteps (one step's change: texts, switch and done-when params checked together,
 * defaults stored as nothing), readStepChange (the browser's untrusted change), the switch preview, the step editor's
 * view and the refused-save messages. No model, no database (the save itself: tests/integration/flow-edit.test.tsx).
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { buildDraftSteps, readStepChange, type StepChange } from "@/lib/agent/playbook-save";
import { flowNotesByStep, flowStepEditor, flowStored, flowSwitchPreview, stepSaveErrorText } from "@/lib/agent/flow-view";
import { flowEditEnabled } from "@/lib/agent/flow-edit";
import { questionBudgetOf } from "@/lib/agent/core/stage";
import { FLOW_CHECK_MESSAGES as M, resolveFlow, resolveSteps, stepParamsOf } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS, salesStageDef } from "@/lib/sales-core/stages";

const pb = (patch: Record<string, unknown> = {}) => ({ ...defaultPlaybook("Polar", 500), ...patch }) as Playbook & { flow?: unknown; stages?: unknown; settings?: unknown };
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });
const build = (p: ReturnType<typeof pb>, c: StepChange) => buildDraftSteps(p, c);
const ok = (r: ReturnType<typeof build>) => {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
};

describe("buildDraftSteps: values equal to the defaults store nothing", () => {
  it("every step, saved with its defaults (and empty texts), leaves the playbook exactly as it was: no flow, no stages", () => {
    const p = pb();
    const defaults: StepChange[] = [
      { step: "understand", name: "", goal: "", on: true, params: { afterQuestions: "3", questionsWhenNothingMissing: "1" } },
      { step: "recommend", name: "", goal: "", on: true },
      { step: "quote_close", name: "", goal: "", params: { enterOnPriceAsked: true } },
      { step: "order_form", name: "", goal: "" },
      { step: "after", name: "", goal: "" },
      { step: "open" },
      // The platform's own texts typed in, and surrounding spaces: still the default.
      { step: "understand", name: " Understand ", goal: salesStageDef("understand").goal },
    ];
    for (const c of defaults) {
      const r = ok(build(p, c));
      expect(r.changed, c.step).toBe(false);
      expect(r.value).toEqual(p);
      expect("flow" in r.value || "stages" in r.value).toBe(false);
    }
  });

  it("a stored budget of 3 stays as stored when the number is unchanged; a change back to the default removes the key", () => {
    expect(ok(build(pb({ questionBudget: 3 }), { step: "understand", params: { afterQuestions: 3 } })).changed).toBe(false);
    const back = ok(build(pb({ questionBudget: 5 }), { step: "understand", params: { afterQuestions: 3 } }));
    expect(back.changed).toBe(true);
    expect("questionBudget" in back.value).toBe(false);
    expect(questionBudgetOf(back.value)).toBe(3);
  });

  it("switching a step back on and its params back to the defaults removes the stored flow", () => {
    const p = pb({ flow: { v: 1, steps: flowOff("recommend").steps.map((s) => (s.id === "quote_close" ? { ...s, params: { enterOnPriceAsked: false } } : s)) } });
    const a = ok(build(p, { step: "recommend", on: true }));
    expect(a.value.flow).toEqual({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "quote_close" ? { params: { enterOnPriceAsked: false } } : {}) })) });
    const b = ok(build(a.value, { step: "quote_close", params: { enterOnPriceAsked: true } }));
    expect("flow" in b.value).toBe(false);
  });

  it("a name back to empty removes the step's texts, and an empty stages object goes", () => {
    const p = pb({ stages: { understand: { title: "Discovery" } } });
    const r = ok(build(p, { step: "understand", name: "" }));
    expect("stages" in r.value).toBe(false);
  });
});

describe("buildDraftSteps: each field round-trips into what the engine reads", () => {
  it("name and goal: stored as the step texts, read by resolveSteps", () => {
    const r = ok(build(pb(), { step: "recommend", name: "  Suggest a set ", goal: "Suggest one set that fits." }));
    expect(r.value.stages).toEqual({ recommend: { title: "Suggest a set", goal: "Suggest one set that fits." } });
    const s = resolveSteps(resolveFlow(r.value.flow), r.value.stages).find((x) => x.id === "recommend")!;
    expect([s.title, s.goal, s.overridden.title, s.overridden.goal]).toEqual(["Suggest a set", "Suggest one set that fits.", true, true]);
    expect(r.value.flow).toBeUndefined();
  });

  it("on/off for Understand and Recommend: stored as `on: false`, run by resolveFlow", () => {
    const a = ok(build(pb(), { step: "recommend", on: false }));
    expect(a.value.flow).toEqual(flowOff("recommend"));
    expect(a.notes).toEqual([M.noteNoRecommend]);
    const b = ok(build(a.value, { step: "understand", on: false }));
    expect(b.value.flow).toEqual(flowOff("understand", "recommend"));
    expect(b.notes).toEqual([M.noteNoQuestions]);
    expect(resolveFlow(b.value.flow).steps.filter((s) => s.on).map((s) => s.id)).toEqual(["open", "quote_close", "order_form", "after"]);
  });

  it("Understand's numbers: the question budget (never in the flow) and 'ask at least N', read by stepParamsOf", () => {
    const r = ok(build(pb(), { step: "understand", params: { afterQuestions: "5", questionsWhenNothingMissing: "2" } }));
    expect(r.value.questionBudget).toBe(5);
    expect(r.value.flow).toEqual({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { params: { questionsWhenNothingMissing: 2 } } : {}) })) });
    const u = resolveFlow(r.value.flow).steps.find((s) => s.id === "understand")!;
    expect(stepParamsOf("understand", u.params)).toMatchObject({ questionsWhenNothingMissing: 2, exchangesWhenNothingMissing: 3, afterQuestions: "budget" });
  });

  it("Quote's toggle: enterOnPriceAsked false, so the price question no longer enters the step", () => {
    const r = ok(build(pb(), { step: "quote_close", params: { enterOnPriceAsked: false } }));
    const q = resolveFlow(r.value.flow).steps.find((s) => s.id === "quote_close")!;
    expect(q.enterWhen).toEqual({ is: "quote", in: ["awaiting_approval"] });
  });

  it("several parts of one step in one change, written together", () => {
    const r = ok(build(pb(), { step: "recommend", name: "Suggest", on: false }));
    expect(r.value.stages).toEqual({ recommend: { title: "Suggest" } });
    expect(r.value.flow).toEqual(flowOff("recommend"));
  });
});

describe("buildDraftSteps: refusals keyed by field, nothing to write", () => {
  const refused = (p: ReturnType<typeof pb>, c: StepChange) => {
    const r = build(p, c);
    if (r.ok) throw new Error("expected a refusal");
    return r.errors;
  };
  it("texts", () => {
    expect(refused(pb(), { step: "understand", name: "x".repeat(41) })).toEqual({ "stages.understand.title": "At most 40 characters." });
    expect(refused(pb(), { step: "understand", goal: "Ask.\nThen quote." })).toEqual({ "stages.understand.goal": "One line only." });
    expect(refused(pb(), { step: "understand", goal: "Moves on when the buyer is ready." })).toEqual({ "stages.understand.goal": "Say what the stage is for; when it moves on is set by the platform." });
    expect(refused(pb(), { step: "open", name: "Hello" })).toEqual({ "stages.open.title": "Open's name and goal are set by the platform." });
  });
  it("a name another step has: at the name typed", () => {
    expect(refused(pb(), { step: "understand", name: "recommend" })).toEqual({ "stages.understand.title": M.sameName });
  });
  it("numbers out of range, or not a whole number", () => {
    expect(refused(pb(), { step: "understand", params: { afterQuestions: "7" } })).toEqual({ "flow.steps.understand.afterQuestions": M.wholeNumber(2, 6) });
    expect(refused(pb(), { step: "understand", params: { afterQuestions: "1" } })).toEqual({ "flow.steps.understand.afterQuestions": M.wholeNumber(2, 6) });
    expect(refused(pb(), { step: "understand", params: { questionsWhenNothingMissing: "0" } })).toEqual({ "flow.steps.understand.questionsWhenNothingMissing": M.wholeNumber(1, 6) });
    expect(refused(pb(), { step: "understand", params: { questionsWhenNothingMissing: "2.5" } })).toEqual({ "flow.steps.understand.questionsWhenNothingMissing": M.wholeNumber(1, 6) });
  });
  it("switches the engine does not allow, and params a step does not have", () => {
    expect(refused(pb(), { step: "open", on: false })).toEqual({ "flow.steps.open": M.openFirst });
    expect(refused(pb(), { step: "quote_close", on: false })).toMatchObject({ "flow.outcome": M.paidOnCallNeeds });
    expect(refused(pb(), { step: "recommend", params: { enterOnPriceAsked: false } })).toEqual({ "flow.steps.recommend.enterOnPriceAsked": M.settingNotYet });
  });
  it("texts and flow together: every error of the change at once", () => {
    expect(refused(pb(), { step: "understand", name: "x".repeat(41), params: { afterQuestions: "9" } })).toEqual({
      "stages.understand.title": "At most 40 characters.", "flow.steps.understand.afterQuestions": M.wholeNumber(2, 6),
    });
  });
  it("'Only with a quote' still holds; a stored flow that cannot be read is refused (start again instead)", () => {
    expect(refused(pb({ flow: { v: 1, steps: "nope" } }), { step: "recommend", on: false })).toEqual({ flow: M.unreadable });
  });
});

describe("readStepChange: the browser's change, untrusted", () => {
  it("keeps only a known step, texts, a boolean switch and the editable params", () => {
    expect(readStepChange({ step: "understand", name: "A", goal: "B", on: false, params: { afterQuestions: "4", questionsWhenNothingMissing: 2, ceiling: 3, factsKnown: false } }))
      .toEqual({ step: "understand", name: "A", goal: "B", on: false, params: { afterQuestions: "4", questionsWhenNothingMissing: 2 } });
    expect(readStepChange({ step: "quote_close", on: "yes", params: { enterOnPriceAsked: false } })).toEqual({ step: "quote_close", params: { enterOnPriceAsked: false } });
    for (const bad of [null, "x", { step: "custom" }, { step: "__proto__" }, {}]) expect(readStepChange(bad)).toBeNull();
  });
});

describe("the editor's view, the switch preview and the messages", () => {
  it("switching Recommend off: one sentence, with the check's note", () => {
    expect(flowSwitchPreview(pb(), "recommend")).toEqual({
      to: false, problem: null,
      sentence: "Without Recommend, the agent goes from Understand straight to Quote and close. Prices open when the questions are done, or when the buyer asks.",
    });
    expect(flowSwitchPreview(pb({ flow: flowOff("recommend") }), "understand")?.sentence).toBe(
      "Without Understand, the agent goes from Open straight to Quote and close. The agent will ask only what the quote needs, then quote.",
    );
    expect(flowSwitchPreview(pb({ flow: flowOff("recommend") }), "recommend")).toMatchObject({ to: true, sentence: "With Recommend on, the agent goes from Understand to Recommend, then to Quote and close." });
    expect(flowSwitchPreview(pb(), "open")).toBeNull();
    expect(flowSwitchPreview(pb({ flow: "junk" }), "recommend")).toBeNull();
  });

  it("the check's refusal of the switched flow shows as its problem", () => {
    // Understand named "Recommend" is fine while Recommend is off; switching Recommend on clashes.
    const p = pb({ flow: flowOff("recommend"), stages: { understand: { title: "Recommend" } } });
    expect(flowSwitchPreview(p, "recommend")?.problem).toBe("Two steps have the same name.");
  });

  it("notes show under their step", () => {
    expect(flowNotesByStep(pb({ flow: flowOff("recommend") }))).toEqual([{ step: "recommend", text: "Prices open when the questions are done, or when the buyer asks.", tone: "info", question: false }]);
    expect(flowNotesByStep(pb({ flow: flowOff("understand", "recommend") }))).toEqual([{ step: "understand", text: "The agent will ask only what the quote needs, then quote.", tone: "info", question: false }]);
  });

  it("the step editor: Understand's two numbers, Quote's toggle, the locked sentence elsewhere, no texts for Open", () => {
    const u = flowStepEditor(pb({ questionBudget: 4 }), "understand");
    expect(u.params).toEqual([
      { param: "afterQuestions", kind: "number", value: 4, default: 3, min: 2, max: 6 },
      { param: "questionsWhenNothingMissing", kind: "number", value: 1, default: 1, min: 1, max: 6 },
    ]);
    expect([u.texts, u.switchable, u.platformName, u.ownName, u.lockedDone]).toEqual([true, true, "Understand", "", null]);
    expect(flowStepEditor(pb(), "quote_close").params).toEqual([{ param: "enterOnPriceAsked", kind: "toggle", value: true, default: true }]);
    const open = flowStepEditor(pb(), "open");
    expect([open.texts, open.switchable, open.params, open.lockedDone]).toEqual([false, false, [], "Ends once the agent has sent its first message."]);
    expect(flowStepEditor(pb(), "recommend").lockedDone).toBe("Ends when the buyer confirms the recommendation.");
    expect(flowStepEditor(pb(), "after").lockedDone).toBe("The last step: the agent answers questions until the order is paid.");
    expect(flowStepEditor(pb({ stages: { recommend: { goal: "Suggest one set." } } }), "recommend").ownGoal).toBe("Suggest one set.");
  });

  it("refused-save messages in the screen's words; stored or not; the switch reads the server env", () => {
    expect(stepSaveErrorText("At most 40 characters.")).toBe("At most 40 characters.");
    expect(stepSaveErrorText(M.wholeNumber(2, 6))).toBe("Enter a whole number from 2 to 6.");
    expect(stepSaveErrorText("Say what the stage is for; when it moves on is set by the platform.")).toBe("Say what the step is for. When it moves on is set by the platform.");
    expect(stepSaveErrorText(M.unreadable)).toBe("This flow could not be read. Buyers get the standard flow until it is fixed.");
    expect([flowStored(pb()), flowStored(pb({ stages: { open: {} } })), flowStored(pb({ flow: flowOff("recommend") }))]).toEqual([false, true, true]);
    // "Standard flow" also needs the question budget at its default (3): stored as 3 is the default.
    expect([flowStored(pb({ questionBudget: 4 })), flowStored(pb({ questionBudget: 2 })), flowStored(pb({ questionBudget: 3 }))]).toEqual([true, true, false]);
    expect([flowEditEnabled({}), flowEditEnabled({ FLOW_EDIT_ENABLED: "0" }), flowEditEnabled({ FLOW_EDIT_ENABLED: " 1 " })]).toEqual([false, false, true]);
  });
});
