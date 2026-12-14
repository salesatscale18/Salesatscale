/**
 * Steps manager WP1: the Conversation flow screen's view model (lib/agent/flow-view.ts), pure. The standard flow,
 * Recommend off, Understand and Recommend off, a stored flow that cannot be read, a playbook with edited cards,
 * extra questions and changed params, and a flow the check refuses. No model, no database.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { flowCheckText, flowLine, flowView } from "@/lib/agent/flow-view";
import { stageShowsPlay } from "@/lib/agent/v2/sale-cards";
import { DEFAULT_FLOW, FLOW_CHECK_MESSAGES, resolveFlow } from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { partLines } from "@/app/app/[account]/setup/playbook/summaries";

const pb = (patch: Record<string, unknown> = {}): Playbook => ({ ...defaultPlaybook("Polar", 500), ...patch }) as Playbook;
const flowOff = (...off: string[]) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(off.includes(id) ? { on: false } : {}) })) });
const step = (v: ReturnType<typeof flowView>, id: string) => v.steps.find((s) => s.id === id)!;
const CARD = { when: "The buyer says it is too much.", do: ["Ask what they compare with."], example: "Compared with what?", notThis: "Lower the price." };

describe("Conversation flow view: the standard flow", () => {
  const v = flowView(pb());

  it("six steps in order, all numbered, Open and the closing steps locked, the two others on", () => {
    expect(v.steps.map((s) => [s.id, s.number, s.state, s.lock])).toEqual([
      ["open", 1, "locked", "always_first"],
      ["understand", 2, "on", null],
      ["recommend", 3, "on", null],
      ["quote_close", 4, "locked", "follows_ending"],
      ["order_form", 5, "locked", "follows_ending"],
      ["after", 6, "locked", "follows_ending"],
    ]);
    expect(v.steps.map((s) => s.name)).toEqual(["Open", "Understand", "Recommend", "Quote and close", "Order form", "After"]);
    expect(v.steps.every((s) => !s.ownName && !s.ownGoal)).toBe(true);
    // The screen's own words, not the model-facing goal.
    expect(step(v, "understand").goal).toBe("Find out what decides which products and how many.");
    expect(v.standard).toBe(true);
    expect(v.outcome).toBe("paid_on_call");
    expect(v.check).toEqual({ alerts: [], notes: [] });
  });

  it("done when, in plain words, for the default params and the question budget", () => {
    expect(v.steps.map((s) => s.doneWhen)).toEqual([
      "Ends once the agent has sent its first message.",
      "Moves on after 3 questions. When the quote's facts are already known: after one question.",
      "Ends when the buyer confirms the recommendation.",
      "Ends when the quote is ready. A buyer who asks the price with everything known comes straight here.",
      "Ends when the order form is sent or the order is signed.",
      null,
    ]);
    // After, the last step: its goal line only.
    expect(step(v, "after").goal).toBe("Answer the buyer's questions until the order is paid. No new selling.");
  });

  it("what belongs to each step: the opening, the questions and cards, the order-form fields", () => {
    expect(step(v, "open").belongs).toEqual([{ to: "opening", text: "Opening message" }]);
    expect(step(v, "understand").belongs).toEqual([{ to: "asks", text: "2 questions" }, { to: "plays", text: "2 cards" }]);
    expect(step(v, "understand").fields).toEqual([{ label: "Business type", need: "quote" }, { label: "Number of sites", need: "quote" }]);
    expect(step(v, "understand").cards).toEqual([{ key: "need", own: false }, { key: "fit", own: false }]);
    expect(step(v, "recommend").belongs).toEqual([{ to: "plays", text: "1 card", play: "fit" }]);
    expect(step(v, "order_form").belongs).toEqual([{ to: "order_form", text: "Order form: 1 field of your own" }]);
    expect(step(v, "order_form").orderFields).toEqual(["Decision maker"]);
    // Quote and close: the offers, counted as the Offers part counts them (a smaller first step + the 5% general discount).
    expect(step(v, "quote_close").belongs).toEqual([{ to: "offers", text: "2 offers" }]);
    expect(partLines(pb(), { plays: { total: 19, withFacts: 0, sharper: 0, noneNeeded: 19, own: 0, suggested: 0 } }).offers.short).toBe("2 offers");
    expect(step(flowView(pb({ maxDiscountBp: 0 })), "quote_close").belongs).toEqual([{ to: "offers", text: "1 offer" }]);
    expect(step(v, "after").belongs).toEqual([]);
    expect(v.anyTime).toEqual({ objections: 0 });
  });

  it("the cards come from the chat rule (stageShowsPlay), not a copy of it", () => {
    for (const key of ["need", "fit", "too_expensive"] as const) {
      const shown = v.steps.some((s) => s.cards.some((c) => c.key === key));
      expect(shown, key).toBe(stageShowsPlay({}, key));
    }
  });

  it("home and menu lines", () => {
    expect(v.line).toEqual({ summary: "6 steps. Ends with an order on the call.", short: "6 steps" });
    expect(partLines(pb(), { plays: { total: 19, withFacts: 0, sharper: 0, noneNeeded: 19, own: 0, suggested: 0 } }).flow).toEqual(v.line);
  });
});

describe("Conversation flow view: steps switched off", () => {
  it("Recommend off: stays in its place, muted, no number, nothing belongs to it; the later steps number down; the note", () => {
    const v = flowView(pb({ flow: flowOff("recommend") }));
    expect(v.steps.map((s) => [s.id, s.number, s.state])).toEqual([
      ["open", 1, "locked"], ["understand", 2, "on"], ["recommend", null, "off"], ["quote_close", 3, "locked"], ["order_form", 4, "locked"], ["after", 5, "locked"],
    ]);
    const r = step(v, "recommend");
    expect([r.on, r.doneWhen, r.belongs, r.cards]).toEqual([false, null, [], []]);
    // Understand still carries both cards (chat prints both there when Recommend is off).
    expect(step(v, "understand").cards.map((c) => c.key)).toEqual(["need", "fit"]);
    expect(v.standard).toBe(false);
    expect(v.check).toEqual({ alerts: [], notes: ["Prices open when the questions are done, or when the buyer asks."] });
    expect(v.line).toEqual({ summary: "5 steps. Recommend is off.", short: "5 steps" });
    expect(flowLine(pb({ flow: flowOff("recommend") })).summary).toBe("5 steps. Recommend is off.");
  });

  it("Understand and Recommend off: four steps, no cards at any step, the questions note", () => {
    const v = flowView(pb({ flow: flowOff("understand", "recommend") }));
    expect(v.steps.map((s) => s.number)).toEqual([1, null, null, 2, 3, 4]);
    expect(v.steps.flatMap((s) => s.cards)).toEqual([]);
    expect(v.check.notes).toEqual(["The agent will ask only what the quote needs, then quote."]);
    expect(v.check.alerts).toEqual([]);
    expect(v.line.summary).toBe("4 steps. Understand and Recommend are off.");
  });
});

describe("Conversation flow view: a stored flow that cannot be read", () => {
  for (const flow of ["junk", { v: 2, steps: [] }, { v: 1, steps: [{ id: "qualify", kind: "qualify" }] }]) {
    it(`${JSON.stringify(flow)}: the standard steps, and the check's message`, () => {
      const v = flowView(pb({ flow }));
      expect(v.steps.map((s) => [s.id, s.number])).toEqual(SALES_STAGE_IDS.map((id, i) => [id, i + 1]));
      expect(v.standard).toBe(false);
      expect(v.check.alerts.length).toBeGreaterThan(0);
      expect(v.line.summary).toBe("6 steps. Ends with an order on the call.");
    });
  }
  it("the unreadable message, about the whole flow", () => {
    expect(flowView(pb({ flow: "junk" })).check.alerts).toEqual([{ message: "This flow could not be read. Buyers get the standard flow until it is fixed.", step: null }]);
  });
  it("the sentence is true: the engine runs the standard flow for a stored flow it cannot read", () => {
    for (const flow of ["junk", { v: 2, steps: [] }, { v: 1, steps: "nope" }]) expect(resolveFlow(flow)).toBe(DEFAULT_FLOW);
  });
});

describe("Conversation flow view: a playbook the company edited", () => {
  const p = pb({
    questionBudget: 4,
    fields: [
      { key: "sites", label: "Number of sites", stage: "before_quote" },
      { key: "today", label: "What they use today", stage: "optional" },
      { key: "vat", label: "VAT number", stage: "before_order_form" },
      { key: "po", label: "PO number", stage: "before_order_form" },
    ],
    objections: [{ objection: "Too expensive", answer: "It pays back in a year." }, { objection: "Not now", answer: "Fine, when?" }],
    plays: { fit: { own: CARD } },
    stages: { understand: { questions: ["Who decides?", "When do you start?"] }, recommend: { title: "Suggest", goal: "Suggest one set." } },
    flow: { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { params: { questionsWhenNothingMissing: 2 } } : id === "quote_close" ? { params: { enterOnPriceAsked: false } } : {}) })) },
  });
  const v = flowView(p);

  it("the company's names and goals, its extra questions, its own card, its fields", () => {
    const r = step(v, "recommend");
    expect([r.name, r.ownName, r.goal, r.ownGoal]).toEqual(["Suggest", true, "Suggest one set.", true]);
    expect(r.belongs).toEqual([{ to: "plays", text: "1 card, your own", play: "fit" }]);
    expect(step(v, "quote_close").belongs).toEqual([{ to: "offers", text: "2 offers" }]);
    const u = step(v, "understand");
    expect(u.questions).toEqual(["Who decides?", "When do you start?"]);
    expect(u.fields).toEqual([{ label: "Number of sites", need: "quote" }, { label: "What they use today", need: "pitch" }]);
    expect(u.cards).toEqual([{ key: "need", own: false }, { key: "fit", own: true }]);
    expect(u.belongs).toEqual([{ to: "asks", text: "2 questions" }, { to: null, text: "2 extra questions" }, { to: "plays", text: "2 cards, 1 your own" }]);
    expect(step(v, "order_form").belongs).toEqual([{ to: "order_form", text: "Order form: 2 fields of your own" }]);
    expect(v.anyTime).toEqual({ objections: 2 });
  });

  it("done when follows the params and the question budget", () => {
    expect(step(v, "understand").doneWhen).toBe("Moves on after 4 questions. When the quote's facts are already known: after 2 questions.");
    expect(step(v, "quote_close").doneWhen).toBe("Ends when the quote is ready. A price question does not skip the steps before it.");
    expect(v.standard).toBe(false);
    expect(v.check).toEqual({ alerts: [], notes: [] });
  });

  it("a flow the check refuses with the playbook's texts: one alert, linked to the step", () => {
    const clash = flowView(pb({ stages: { understand: { title: "Recommend" } }, flow: flowOff() }));
    expect(clash.check.alerts).toEqual([{ message: "Two steps have the same name.", step: "recommend" }]);
    expect(clash.standard).toBe(false);
    // The check reads nothing when no flow is stored.
    expect(flowView(pb({ stages: { understand: { title: "Recommend" } } })).check.alerts).toEqual([]);
  });
});

describe("flow check messages in the screen's words", () => {
  it("every message has its i18n text (same English but \"could not be read\"), the number range is filled in, an unknown one stays as written", () => {
    for (const m of Object.values(FLOW_CHECK_MESSAGES)) {
      if (typeof m === "string" && m !== FLOW_CHECK_MESSAGES.unreadable) expect(flowCheckText(m)).toBe(m);
    }
    // The screen says what happens meanwhile (UX sign-off).
    expect(flowCheckText(FLOW_CHECK_MESSAGES.unreadable)).toBe("This flow could not be read. Buyers get the standard flow until it is fixed.");
    expect(flowCheckText(FLOW_CHECK_MESSAGES.wholeNumber(2, 6))).toBe("Enter a whole number from 2 to 6.");
    expect(flowCheckText("Something new.")).toBe("Something new.");
  });
});
