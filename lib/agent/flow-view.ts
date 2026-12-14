/**
 * Setup · Playbook › Conversation flow (steps manager WP1, read only): the company's conversation as the screen shows
 * it, built from the flow engine and nothing else. Pure; unit-tested; no write path.
 *
 * - Which steps exist, their order and which are on: `storedFlowSteps` (the stored flow as checked on its own, the
 *   standard flow when there is none or it cannot be read), so the screen lists exactly what `resolveFlow` runs.
 * - Numbers, names and goals: `resolveSteps(resolveFlow(flow), stages)` for the steps that are on (numbered by
 *   position), `resolveStages(stages)` for a step that is off. A name or goal the company did not change is shown in
 *   the screen's own words (i18n `flow.step.<id>.*`), never the model-facing default text.
 * - "Done when" in plain words: i18n sentences filled from the step's current params (`stepParamsOf`) and the
 *   playbook's question budget (`questionBudgetOf`).
 * - Cards at a step: read from `stageShowsPlay` (lib/agent/v2/sale-cards.ts), not a second copy of the rule.
 * - The flow check: `validateFlow` with the playbook's sales settings and stage texts, as a save checks it. Errors are
 *   one alert; notes a quiet line.
 *
 * Strings come from `t` (lib/i18n); the screen is UI copy, nothing here is read by the agent.
 */
import { PLAY_KEYS, type Playbook, type PlayKey } from "@/db/schema";
import { t, type MessageKey } from "@/lib/i18n";
import {
  DEFAULT_STEP_PARAMS, FLOW_CHECK_MESSAGES, FLOW_PARAM_LIMITS, FLOW_QUESTION_BUDGET, resolveFlow, resolveSteps, stepParamsOf, validateFlow,
  type StepParamsPatch,
} from "@/lib/sales-core/flow";
import { resolveStages, SALES_STAGE_IDS, STAGE_LIMITS, type SalesStageId } from "@/lib/sales-core/stages";
import { storedFlowSteps } from "./flow-definitions";
import { QUESTION_BUDGET, questionBudgetOf } from "./core/stage";
import { isOrderFormField } from "./playbook-parts";
import { activeOffers, offersOf } from "./offer-settings";
import { stageShowsPlay } from "./v2/sale-cards";

/** What the screen reads of a playbook. */
export type FlowViewSource = Pick<Playbook, "fields" | "objections" | "questionBudget" | "plays" | "maxDiscountBp"> & {
  flow?: unknown; stages?: unknown; settings?: unknown; offers?: unknown;
};

/** Why a step cannot be switched: Open always comes first; Quote, Order form and After follow the ending. */
export type FlowLock = "always_first" | "follows_ending";

/** Where a "belongs to" item links (the page turns it into the part's URL). `null`: plain text, nothing to open. */
export type FlowLinkTo = "opening" | "asks" | "plays" | "offers" | "order_form" | null;

export type FlowBelong = { to: FlowLinkTo; text: string; play?: PlayKey };

export type FlowViewStep = {
  id: SalesStageId;
  /** Its place among the steps that are on (null: off, no number). */
  number: number | null;
  on: boolean;
  /** The company's name for the step, or the screen's default name. */
  name: string;
  ownName: boolean;
  goal: string;
  ownGoal: boolean;
  /** On, off, or locked (with its reason); a locked step is always on. */
  state: "on" | "off" | "locked";
  lock: FlowLock | null;
  /** When the step ends, in plain words, for its current params (null: off, or After, the last step, which has none). */
  doneWhen: string | null;
  /** The quiet "belongs to" line, in order (empty: off, or nothing belongs to it). */
  belongs: FlowBelong[];
  /** The company's extra questions for this step (stage texts). */
  questions: string[];
  /** Understand: the playbook's chat questions, by what they are for. */
  fields: { label: string; need: "quote" | "pitch" }[];
  /** Order form: the playbook's own order-form fields. */
  orderFields: string[];
  /** The sale cards the agent gets in this step (none when off). */
  cards: { key: PlayKey; own: boolean }[];
};

export type FlowCheckView = {
  /** One alert (empty: all is well): each problem in plain words, with the step it is about (null: the whole flow). */
  alerts: { message: string; step: SalesStageId | null }[];
  /** Quiet notes ("Prices open when the questions are done, or when the buyer asks."). */
  notes: string[];
};

export type FlowView = {
  /** Nothing stored (or a flow equal to the standard one): the quiet "Standard flow" label. */
  standard: boolean;
  /** How a conversation ends: one ending is built. */
  outcome: "paid_on_call";
  steps: FlowViewStep[];
  /** "At any time": the objection cards (the playbook's approved objection answers). */
  anyTime: { objections: number };
  check: FlowCheckView;
  /** Home and the part menu. */
  line: { summary: string; short: string };
};

const LOCKS: Partial<Record<SalesStageId, FlowLock>> = { open: "always_first", quote_close: "follows_ending", order_form: "follows_ending", after: "follows_ending" };

/** A stored flow with one step off (the flow check accepts both): used to ask stageShowsPlay which step shows a card. */
const flowWithOff = (off: SalesStageId) => ({ v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === off ? { on: false } : {}) })) });

/**
 * The sale cards each step kind shows, read from the chat rule itself (`stageShowsPlay`): a card belongs to Understand
 * when a flow with only Understand of the two shows it, to Recommend when a flow with only Recommend shows it. Today:
 * Understand "Finding the real need" and "Fitting the solution", Recommend "Fitting the solution".
 */
const CARDS_AT: Partial<Record<SalesStageId, readonly PlayKey[]>> = {
  understand: PLAY_KEYS.filter((k) => stageShowsPlay({ flow: flowWithOff("recommend") }, k)),
  recommend: PLAY_KEYS.filter((k) => stageShowsPlay({ flow: flowWithOff("understand") }, k)),
};

const count = (n: number, one: MessageKey, many: MessageKey, none?: MessageKey, vars: Record<string, string | number> = {}) =>
  n === 0 && none ? t(none, vars) : t(n === 1 ? one : many, { n, ...vars });

/** A flow check message (lib/sales-core FLOW_CHECK_MESSAGES) in the screen's words; an unknown one as written. */
const CHECK_KEYS: Record<string, MessageKey> = {
  [FLOW_CHECK_MESSAGES.unreadable]: "flow.check.unreadable",
  [FLOW_CHECK_MESSAGES.unknownStep]: "flow.check.unknown_step",
  [FLOW_CHECK_MESSAGES.stepTwice]: "flow.check.step_twice",
  [FLOW_CHECK_MESSAGES.stepNotYet]: "flow.check.step_not_yet",
  [FLOW_CHECK_MESSAGES.openFirst]: "flow.check.open_first",
  [FLOW_CHECK_MESSAGES.closingLast]: "flow.check.closing_last",
  [FLOW_CHECK_MESSAGES.orderNotYet]: "flow.check.order_not_yet",
  [FLOW_CHECK_MESSAGES.orderFormNeedsQuote]: "flow.check.order_form_needs_quote",
  [FLOW_CHECK_MESSAGES.afterNeedsOrderForm]: "flow.check.after_needs_order_form",
  [FLOW_CHECK_MESSAGES.paidOnCallNeeds]: "flow.check.paid_on_call_needs",
  [FLOW_CHECK_MESSAGES.outcomeNotYet]: "flow.check.outcome_not_yet",
  [FLOW_CHECK_MESSAGES.settingNotYet]: "flow.check.setting_not_yet",
  [FLOW_CHECK_MESSAGES.quoteOnlyNeedsQuote]: "flow.check.quote_only_needs_quote",
  [FLOW_CHECK_MESSAGES.sameName]: "flow.check.same_name",
  [FLOW_CHECK_MESSAGES.noteNoQuestions]: "flow.check.note_no_questions",
  [FLOW_CHECK_MESSAGES.noteNoRecommend]: "flow.check.note_no_recommend",
};

export function flowCheckText(message: string): string {
  const key = Object.hasOwn(CHECK_KEYS, message) ? CHECK_KEYS[message] : undefined;
  if (key) return t(key);
  const range = /^Enter a whole number from (\d+) to (\d+)\.$/.exec(message);
  return range ? t("flow.check.whole_number", { min: range[1]!, max: range[2]! }) : message;
}

/** The step an error key is about (`steps.<id>[.<param>]`), or null (`_`, `outcome`). */
function stepOfKey(key: string): SalesStageId | null {
  const id = /^steps\.([^.]+)/.exec(key)?.[1];
  return id && (SALES_STAGE_IDS as readonly string[]).includes(id) ? (id as SalesStageId) : null;
}

/** The flow check as a save runs it (with the playbook's sales settings and stage texts). Total. */
export function flowCheckView(p: Pick<FlowViewSource, "flow" | "settings" | "stages">): FlowCheckView & { standard: boolean } {
  const r = validateFlow(p.flow, { settings: p.settings, stages: p.stages });
  const notes = [...new Set(r.notes.map(flowCheckText))];
  if (r.ok) return { alerts: [], notes, standard: r.value === undefined };
  const seen = new Set<string>();
  const alerts: FlowCheckView["alerts"] = [];
  for (const [k, msg] of Object.entries(r.errors)) {
    const message = flowCheckText(msg);
    const step = stepOfKey(k);
    if (seen.has(`${step}|${message}`)) continue;
    seen.add(`${step}|${message}`);
    alerts.push({ message, step });
  }
  return { alerts, notes, standard: false };
}

/**
 * When a step ends, in plain words, for its params (the stored patch) and the playbook's question budget. After, the
 * last step, has no done-when line (null): its goal says it all.
 */
export function doneWhenText(id: SalesStageId, params: StepParamsPatch | Record<string, never>, budget: number): string | null {
  switch (id) {
    case "open":
      return t("flow.done.open");
    case "understand": {
      const n = stepParamsOf("understand", params).questionsWhenNothingMissing;
      return t(n === 1 ? "flow.done.understand_one" : "flow.done.understand", { budget, n });
    }
    case "recommend":
      return t("flow.done.recommend");
    case "quote_close":
      return t(stepParamsOf("quote_close", params).enterOnPriceAsked ? "flow.done.quote_close" : "flow.done.quote_close_no_jump");
    case "order_form":
      return t("flow.done.order_form");
    case "after":
      return null;
  }
}

const NAME_KEY = (id: SalesStageId) => `flow.step.${id}.name` as MessageKey;
const GOAL_KEY = (id: SalesStageId) => `flow.step.${id}.goal` as MessageKey;

/** The conversation flow screen's whole content for a playbook (the draft). Pure and total. */
export function flowView(p: FlowViewSource): FlowView {
  const stored = storedFlowSteps(p);
  const onSteps = resolveSteps(resolveFlow(p.flow), p.stages);
  const texts = resolveStages(p.stages);
  const budget = questionBudgetOf(p);
  const chat = p.fields.filter((f) => !isOrderFormField(f) && f.label.trim());
  const orderFields = p.fields.filter((f) => isOrderFormField(f) && f.label.trim()).map((f) => f.label.trim());
  // Counted as the Offers part's own line counts them (summaries.ts offersLine): the active offers.
  const offers = activeOffers(offersOf(p)).length;

  const steps = stored.steps.map((s): FlowViewStep => {
    const id = s.id as SalesStageId;
    const resolved = onSteps.find((r) => r.id === id);
    const on = s.on && !!resolved;
    const text = resolved ?? texts.find((r) => r.id === id)!;
    const lock = LOCKS[id] ?? null;
    const cards = on ? (CARDS_AT[id] ?? []).map((key) => ({ key, own: !!p.plays?.[key]?.own })) : [];
    const questions = [...text.questions];
    const fields = id === "understand" ? chat.map((f) => ({ label: f.label.trim(), need: f.stage === "before_quote" ? "quote" as const : "pitch" as const })) : [];
    const belongs: FlowBelong[] = [];
    if (on) {
      if (id === "open") belongs.push({ to: "opening", text: t("flow.belongs.opening") });
      if (id === "understand") belongs.push({ to: "asks", text: count(fields.length, "flow.belongs.questions_one", "flow.belongs.questions", "flow.belongs.questions_none") });
      if (id === "quote_close" && offers) belongs.push({ to: "offers", text: count(offers, "flow.belongs.offers_one", "flow.belongs.offers") });
      if (questions.length) belongs.push({ to: null, text: count(questions.length, "flow.belongs.extra_one", "flow.belongs.extra") });
      if (cards.length) {
        const own = cards.filter((c) => c.own).length;
        const text = own
          ? count(cards.length, "flow.belongs.card_own", "flow.belongs.cards_own", undefined, { own })
          : count(cards.length, "flow.belongs.card", "flow.belongs.cards");
        belongs.push({ to: "plays", text, ...(cards.length === 1 ? { play: cards[0]!.key } : {}) });
      }
      if (id === "order_form") belongs.push({ to: "order_form", text: count(orderFields.length, "flow.belongs.order_form_one", "flow.belongs.order_form_n", "flow.belongs.order_form") });
    }
    return {
      id, number: on ? resolved!.number : null, on,
      name: text.overridden.title ? text.title : t(NAME_KEY(id)), ownName: text.overridden.title,
      goal: text.overridden.goal ? text.goal : t(GOAL_KEY(id)), ownGoal: text.overridden.goal,
      state: lock ? "locked" : on ? "on" : "off", lock,
      doneWhen: on ? doneWhenText(id, s.params, budget) : null,
      belongs, questions, fields, orderFields: id === "order_form" ? orderFields : [], cards,
    };
  });

  const check = flowCheckView(p);
  return {
    standard: check.standard && check.alerts.length === 0,
    outcome: "paid_on_call",
    steps,
    anyTime: { objections: p.objections.length },
    check: { alerts: check.alerts, notes: check.notes },
    line: flowLineOf(steps),
  };
}

// ---------------------------------------------------------------------------
// Edits (steps manager WP2): what the switches, the step editor and a refused save show. UI copy only.
// ---------------------------------------------------------------------------

/** The steps a company may switch on or off (the flow check allows these two only). */
export const SWITCHABLE_STEPS: readonly SalesStageId[] = ["understand", "recommend"];

/** What switching a step would do, said before the save: one sentence, the flow check's note, or its refusal. */
export type FlowSwitchPreview = { to: boolean; sentence: string; problem: string | null };

/** The stored flow as the check reads it on its own: false when there is one and it cannot be read. */
export function flowReadable(p: Pick<FlowViewSource, "flow">): boolean {
  return p.flow === undefined || p.flow === null || validateFlow(p.flow).ok;
}

/**
 * Switching step `id` (Understand or Recommend) the other way, before it is saved: "Without Recommend, the agent goes
 * from Understand straight to Quote and close." (or, switching on, where it comes back), followed by the flow check's
 * note for the new flow; `problem`: the check's refusal of it (the save would be refused). Null for a step that has no
 * switch, or when the stored flow cannot be read.
 */
export function flowSwitchPreview(p: FlowViewSource, id: SalesStageId): FlowSwitchPreview | null {
  if (!SWITCHABLE_STEPS.includes(id) || !flowReadable(p)) return null;
  const stored = storedFlowSteps(p);
  const to = !stored.steps.find((s) => s.id === id)!.on;
  const steps = stored.steps.map((s) => ({ ...s, on: s.id === id ? to : s.on }));
  const flow = { v: 1, steps: steps.map((s) => ({ id: s.id, kind: s.kind, ...(s.on ? {} : { on: false }), ...(Object.keys(s.params).length ? { params: s.params } : {}) })) };
  const names = new Map(flowView(p).steps.map((s) => [s.id, s.name] as const));
  const at = steps.findIndex((s) => s.id === id);
  const from = [...steps.slice(0, at)].reverse().find((s) => s.on);
  const next = steps.slice(at + 1).find((s) => s.on);
  const vars = { name: names.get(id)!, from: names.get(from?.id as SalesStageId) ?? "", to: names.get(next?.id as SalesStageId) ?? "" };
  const r = validateFlow(flow, { settings: p.settings, stages: p.stages });
  const notes = [...new Set(r.notes.map(flowCheckText))];
  const sentence = [t(to ? "flow.edit.switch_on" : "flow.edit.switch_off", vars), ...notes].join(" ");
  const problem = r.ok ? null : [...new Set(Object.values(r.errors).map(flowCheckText))].join(" ");
  return { to, sentence, problem };
}

/** The step a flow check note is about (it shows under that step), from the note's own text. */
const NOTE_STEP: Record<string, SalesStageId> = {
  [FLOW_CHECK_MESSAGES.noteNoRecommend]: "recommend",
  [FLOW_CHECK_MESSAGES.noteNoQuestions]: "understand",
};

/** The flow check's notes for the stored flow, each with the step it shows under. */
export function flowNotesByStep(p: Pick<FlowViewSource, "flow" | "settings" | "stages">): { step: SalesStageId | null; text: string }[] {
  const r = validateFlow(p.flow, { settings: p.settings, stages: p.stages });
  return [...new Set(r.notes)].map((n) => ({ step: NOTE_STEP[n] ?? null, text: flowCheckText(n) }));
}

/** Messages of a refused step save that are not flow check messages: the stage-text check's and the save's own. */
const SAVE_KEYS: Record<string, MessageKey> = {
  "Must be text.": "flow.edit.err.text",
  "One line only.": "flow.edit.err.one_line",
  "Say what the stage is for; when it moves on is set by the platform.": "flow.edit.err.moves_on",
  "Open's name and goal are set by the platform.": "flow.edit.err.open_texts",
  "This change could not be read. Reload the page and try again.": "flow.edit.err.unread",
  "Conversation flow edits are not switched on.": "flow.edit.err.off",
};

/** A refused step save's message in the screen's words (an unknown one as written). */
export function stepSaveErrorText(message: string): string {
  const key = Object.hasOwn(SAVE_KEYS, message) ? SAVE_KEYS[message] : undefined;
  if (key) return t(key);
  const max = /^At most (\d+) characters\.$/.exec(message);
  if (max) return t("flow.edit.err.max", { n: max[1]! });
  return flowCheckText(message);
}

/** One done-when field of the step editor (the engine's name, its value, default and limits). */
export type StepParamField =
  | { param: "afterQuestions" | "questionsWhenNothingMissing"; kind: "number"; value: number; default: number; min: number; max: number }
  | { param: "enterOnPriceAsked"; kind: "toggle"; value: boolean; default: boolean };

/** What the step editor shows for one step. */
export type FlowStepEditor = {
  step: FlowViewStep;
  /** The screen's default name and goal (the placeholders): never the model-facing text. */
  platformName: string;
  platformGoal: string;
  /** The company's own name and goal as stored ("" when it has none). */
  ownName: string;
  ownGoal: string;
  /** Name and goal are editable (not for Open). */
  texts: boolean;
  limits: { name: number; goal: number };
  /** Done when: the fields of this step, or (none) the locked sentence. */
  params: StepParamField[];
  lockedDone: string | null;
  /** The switch (Understand, Recommend): what switching it would do. */
  switchable: boolean;
  preview: FlowSwitchPreview | null;
  /** The flow check's note that belongs to this step. */
  notes: string[];
  readable: boolean;
};

/** The step editor's content for step `id` of a playbook (the draft). Pure. */
export function flowStepEditor(p: FlowViewSource, id: SalesStageId): FlowStepEditor {
  const step = flowView(p).steps.find((s) => s.id === id)!;
  const stored = storedFlowSteps(p).steps.find((s) => s.id === id)!;
  const text = resolveStages(p.stages).find((s) => s.id === id)!;
  const params: StepParamField[] = [];
  if (id === "understand") {
    const u = stepParamsOf("understand", stored.params);
    params.push(
      { param: "afterQuestions", kind: "number", value: questionBudgetOf(p), default: QUESTION_BUDGET.default, ...FLOW_QUESTION_BUDGET },
      { param: "questionsWhenNothingMissing", kind: "number", value: u.questionsWhenNothingMissing, default: DEFAULT_STEP_PARAMS.understand.questionsWhenNothingMissing, ...FLOW_PARAM_LIMITS.questions },
    );
  }
  if (id === "quote_close") {
    params.push({ param: "enterOnPriceAsked", kind: "toggle", value: stepParamsOf("quote_close", stored.params).enterOnPriceAsked, default: DEFAULT_STEP_PARAMS.quote_close.enterOnPriceAsked });
  }
  const readable = flowReadable(p);
  return {
    step,
    platformName: t(NAME_KEY(id)),
    platformGoal: t(GOAL_KEY(id)),
    ownName: text.overridden.title ? text.title : "",
    ownGoal: text.overridden.goal ? text.goal : "",
    texts: id !== "open",
    limits: { name: STAGE_LIMITS.title, goal: STAGE_LIMITS.goal },
    params,
    lockedDone: params.length ? null : id === "after" ? t("flow.edit.done_after") : doneWhenText(id, stored.params, questionBudgetOf(p)),
    switchable: SWITCHABLE_STEPS.includes(id),
    preview: flowSwitchPreview(p, id),
    notes: flowNotesByStep(p).filter((n) => n.step === id).map((n) => n.text),
    readable,
  };
}

/** Nothing of the flow is stored: no flow and no step texts ("Standard flow"; else "Back to the standard flow"). */
export function flowStored(p: Pick<FlowViewSource, "flow" | "stages">): boolean {
  return (p.flow !== undefined && p.flow !== null) || (p.stages !== undefined && p.stages !== null);
}

/** "6 steps. Ends with an order on the call." / "5 steps. Recommend is off." (home), "6 steps" (menu). */
function flowLineOf(steps: readonly Pick<FlowViewStep, "on" | "name">[]): { summary: string; short: string } {
  const n = steps.filter((s) => s.on).length;
  const off = steps.filter((s) => !s.on).map((s) => s.name);
  const summary = off.length === 0 ? t("playbook.sum.flow_all_on", { n })
    : off.length === 1 ? t("playbook.sum.flow_one_off", { n, name: off[0]! })
    : t("playbook.sum.flow_two_off", { n, a: off.slice(0, -1).join(", "), b: off[off.length - 1]! });
  return { summary, short: t("playbook.sum.flow_short", { n }) };
}

/** The Conversation flow line for Playbook home and the part menu. */
export function flowLine(p: FlowViewSource): { summary: string; short: string } {
  return flowView(p).line;
}
