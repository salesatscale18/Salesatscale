/**
 * Setup · Playbook › Conversation flow (steps manager WP1, read only): the company's conversation as the screen shows
 * it, built from the flow engine and nothing else. Pure; unit-tested; no write path.
 *
 * - Which steps exist, their order and which are on: `storedFlowSteps` (the stored flow as checked on its own, the
 *   standard flow when there is none or it cannot be read), so the screen lists exactly what `resolveFlow` runs.
 * - Numbers, names and goals: `stepContent` (lib/agent/step-content.ts: resolveSteps for the steps that are on,
 *   numbered by position, resolveStages for a step that is off). A name or goal the company did not change is shown in
 *   the screen's own words (i18n `flow.step.<id>.*`), never the model-facing default text.
 * - "Done when" in plain words: i18n sentences filled from the step's current params (`stepParamsOf`) and the
 *   playbook's question budget (`questionBudgetOf`).
 * - Each step's name, goal, questions and cards: `stepContent` (lib/agent/step-content.ts), the resolver the chat stage
 *   block reads too (cards: the platform table lib/sales-core/step-cards.ts), not a second copy of the rule.
 * - The flow check: `validateFlow` with the playbook's sales settings and stage texts, as a save checks it. Errors are
 *   one alert; notes a quiet line.
 *
 * Strings come from `t` (lib/i18n); the screen is UI copy, nothing here is read by the agent.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { t, type MessageKey } from "@/lib/i18n";
import {
  DEFAULT_STEP_PARAMS, FLOW_CHECK_MESSAGES, FLOW_PARAM_LIMITS, FLOW_QUESTION_BUDGET, resolveFlow, stepParamsOf, validateFlow,
  type StepParamsPatch,
} from "@/lib/sales-core/flow";
import { SALES_STAGE_IDS, STAGE_LIMITS, type SalesStageId } from "@/lib/sales-core/stages";
import { storedFlowSteps } from "./flow-definitions";
import { QUESTION_BUDGET, questionBudgetOf } from "./core/stage";
import { activeOffers, offersOf } from "./offer-settings";
import { movedFields, questionNotes, questionSteps, stepContent, type QuestionNote } from "./step-content";
import type { QuestionNeed, QuestionRef } from "./playbook-save";
import { isOrderFormField } from "./playbook-parts";

/** What the screen reads of a playbook. */
export type FlowViewSource = Pick<Playbook, "fields" | "objections" | "questionBudget" | "plays" | "maxDiscountBp"> & {
  flow?: unknown; stages?: unknown; settings?: unknown; offers?: unknown;
};

/** Why a step cannot be switched: Open always comes first; Quote, Order form and After follow the ending. */
export type FlowLock = "always_first" | "follows_ending";

/** Where a "belongs to" item links (the page turns it into the part's URL). `null`: plain text, nothing to open. */
export type FlowLinkTo = "opening" | "asks" | "plays" | "offers" | "order_form" | "step" | null;

/** `muted`: shown quietly (a step that is off still shows its number of questions). */
export type FlowBelong = { to: FlowLinkTo; text: string; play?: PlayKey; muted?: true };

/**
 * One note of the flow screen, shown as a line of its own. `tone`: "warn" for a question that will not be asked (an
 * amber warning), "info" for every other note (a quiet line). `question`: a note about a question (in the step editor
 * it sits at the top of "What to find out").
 */
export type FlowNote = { step: SalesStageId | null; text: string; tone: "warn" | "info"; question: boolean };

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

/**
 * The conversation flow screen's whole content for a playbook (the draft). Pure and total. `questionsInSteps` (flow
 * edits on, WP4): each step before the quote shows "N questions" (its own fields and extra questions), linked to its
 * editor; off: exactly the read-only screen of WP1 to WP3.
 */
export function flowView(p: FlowViewSource, opts: { questionsInSteps?: boolean } = {}): FlowView {
  const stored = storedFlowSteps(p);
  const flow = resolveFlow(p.flow);
  const budget = questionBudgetOf(p);
  // Counted as the Offers part's own line counts them (summaries.ts offersLine): the active offers.
  const offers = activeOffers(offersOf(p)).length;
  const asks = new Set(questionSteps(flow).map((s) => s.id));

  const steps = stored.steps.map((s): FlowViewStep => {
    const id = s.id as SalesStageId;
    const c = stepContent(p, flow, id)!;
    const on = s.on && c.on;
    const lock = LOCKS[id] ?? null;
    const cards = on ? c.cards : [];
    const questions = c.questions.extra;
    const fields = c.questions.fields.map((f) => ({ label: f.label, need: f.need }));
    const orderFields = c.questions.orderFields.map((f) => f.label);
    const belongs: FlowBelong[] = [];
    if (on) {
      if (id === "open") belongs.push({ to: "opening", text: t("flow.belongs.opening") });
      if (opts.questionsInSteps) {
        // WP4: a step's own questions (its fields and its extra questions), opened in its editor.
        const n = fields.length + questions.length;
        if (asks.has(id) && (n || id === "understand")) belongs.push({ to: "step", text: count(n, "flow.belongs.questions_one", "flow.belongs.questions", "flow.belongs.questions_none") });
      } else if (id === "understand") belongs.push({ to: "asks", text: count(fields.length, "flow.belongs.questions_one", "flow.belongs.questions", "flow.belongs.questions_none") });
      if (id === "quote_close" && offers) belongs.push({ to: "offers", text: count(offers, "flow.belongs.offers_one", "flow.belongs.offers") });
      if (questions.length && !opts.questionsInSteps) belongs.push({ to: null, text: count(questions.length, "flow.belongs.extra_one", "flow.belongs.extra") });
      if (cards.length) {
        const own = cards.filter((x) => x.own).length;
        const text = own
          ? count(cards.length, "flow.belongs.card_own", "flow.belongs.cards_own", undefined, { own })
          : count(cards.length, "flow.belongs.card", "flow.belongs.cards");
        belongs.push({ to: "plays", text, ...(cards.length === 1 ? { play: cards[0]!.key } : {}) });
      }
      if (id === "order_form") belongs.push({ to: "order_form", text: count(orderFields.length, "flow.belongs.order_form_one", "flow.belongs.order_form_n", "flow.belongs.order_form") });
    } else if (opts.questionsInSteps && asks.has(id) && fields.length + questions.length) {
      // WP4: a step that is off still shows how many questions it holds, quietly (they are not asked while it is off).
      belongs.push({ to: "step", text: count(fields.length + questions.length, "flow.belongs.questions_one", "flow.belongs.questions"), muted: true });
    }
    return {
      id, number: on ? c.number : null, on,
      name: c.ownTitle ? c.title : t(NAME_KEY(id)), ownName: c.ownTitle,
      goal: c.ownGoal ? c.goal : t(GOAL_KEY(id)), ownGoal: c.ownGoal,
      state: lock ? "locked" : on ? "on" : "off", lock,
      doneWhen: on ? doneWhenText(id, s.params, budget) : null,
      belongs, questions, fields, orderFields, cards,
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

/** A note about a question (lib/agent/step-content.ts questionNotes) in the screen's words. */
export function questionNoteText(n: Pick<QuestionNote, "kind" | "label">): string {
  return t(n.kind === "quote_at_quote" ? "flow.note.quote_at_quote" : "flow.note.pitch_not_asked", { label: n.label });
}

/**
 * The flow check's notes for the stored flow, each with the step it shows under. With `questions` (WP4: the screen with
 * questions in their steps): also the notes about questions whose step is off, under that step.
 */
export function flowNotesByStep(
  p: Pick<FlowViewSource, "flow" | "settings" | "stages"> & { fields?: FlowViewSource["fields"] }, opts: { questions?: boolean } = {},
): FlowNote[] {
  const r = validateFlow(p.flow, { settings: p.settings, stages: p.stages });
  const flowNotes = [...new Set(r.notes)].map((n): FlowNote => ({ step: NOTE_STEP[n] ?? null, text: flowCheckText(n), tone: "info", question: false }));
  const asked = opts.questions && p.fields ? questionNotes(p.fields, resolveFlow(p.flow)).map((n): FlowNote => ({
    step: n.step as SalesStageId, text: questionNoteText(n), tone: n.kind === "pitch_not_asked" ? "warn" : "info", question: true,
  })) : [];
  return [...flowNotes, ...asked];
}

/** Messages of a refused step save that are not flow check messages: the stage-text check's and the save's own. */
const SAVE_KEYS: Record<string, MessageKey> = {
  "Must be text.": "flow.edit.err.text",
  "One line only.": "flow.edit.err.one_line",
  "Say what the stage is for; when it moves on is set by the platform.": "flow.edit.err.moves_on",
  "Open's name and goal are set by the platform.": "flow.edit.err.open_texts",
  "This change could not be read. Reload the page and try again.": "flow.edit.err.unread",
  "Conversation flow edits are not switched on.": "flow.edit.err.off",
  "Questions belong to the steps before the quote.": "flow.edit.err.not_question_step",
  "The Order form step holds only order-form fields.": "flow.edit.err.form_only",
  "This row changed in the meantime. Reload the page and try again.": "flow.edit.err.changed",
  "At most 5 questions.": "flow.edit.err.five_questions",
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
  /** The flow check's notes that belong to this step, not about questions (under the step's title). */
  notes: FlowNote[];
  /** The notes about this step's questions (at the top of "What to find out"; under the title when it has no list). */
  questionNotes: FlowNote[];
  readable: boolean;
  /**
   * "What to find out" (WP4, flow edits on): the step's questions as one sortable list, or null for a step that holds
   * none (Quote and close, After). `form`: the Order form step (its order-form fields, never asked in conversation).
   * `targets`: the other steps a question can move to (steps before the quote), with their names.
   */
  board: { form: boolean; items: QuestionRow[]; targets: { id: SalesStageId; name: string }[]; /** The playbook's number of fields (a new one's place). */ total: number } | null;
};

/** One question of a step's list: what the save needs to name it (`ref`), and what the row shows and edits. */
export type QuestionRow = {
  ref: QuestionRef;
  /** Its error keys' prefix: `field.<i>` (its place in the playbook's fields) or `stages.<id>.questions.<n>`. */
  at: string;
  label: string; need: QuestionNeed; example: string; hint: string;
  /** "If the buyer does not answer" (design 2C); only on a question needed for the quote. */
  ifNoAnswer?: "assume" | "must_have";
  /** Its place among the step's questions of its kind (facts, or extra questions), for "Move up" / "Move down". */
  pos: number; of: number;
};

/** The step editor's content for step `id` of a playbook (the draft). Pure. */
export function flowStepEditor(p: FlowViewSource, id: SalesStageId): FlowStepEditor {
  const step = flowView(p).steps.find((s) => s.id === id)!;
  const stored = storedFlowSteps(p).steps.find((s) => s.id === id)!;
  // The company's own name and goal (empty: the platform's), read through the same resolver as the screen and the chat.
  const c = stepContent(p, resolveFlow(p.flow), id);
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
  const board = stepBoard(p, id);
  const notes = flowNotesByStep(p, { questions: true }).filter((n) => n.step === id);
  return {
    step,
    platformName: t(NAME_KEY(id)),
    platformGoal: t(GOAL_KEY(id)),
    ownName: c?.ownTitle ? c.title : "",
    ownGoal: c?.ownGoal ? c.goal : "",
    texts: id !== "open",
    limits: { name: STAGE_LIMITS.title, goal: STAGE_LIMITS.goal },
    params,
    lockedDone: params.length ? null : id === "after" ? t("flow.edit.done_after") : doneWhenText(id, stored.params, questionBudgetOf(p)),
    switchable: SWITCHABLE_STEPS.includes(id),
    preview: flowSwitchPreview(p, id),
    notes: notes.filter((n) => !n.question || !board),
    questionNotes: board ? notes.filter((n) => n.question) : [],
    readable,
    board,
  };
}

/** The step's questions for the editor's list (flowStepEditor `board`). Pure. */
export function stepBoard(p: FlowViewSource, id: SalesStageId): FlowStepEditor["board"] {
  const flow = resolveFlow(p.flow);
  const asks = questionSteps(flow).map((s) => s.id as SalesStageId);
  const form = flow.steps.find((s) => s.kind === "order_form")?.id === id;
  if (!asks.includes(id) && !form) return null;
  const c = stepContent(p, flow, id);
  if (!c) return null;
  const index = new Map(p.fields.map((f, i) => [f.key, i] as const));
  const byKey = new Map(p.fields.map((f) => [f.key, f] as const));
  const facts = form ? c.questions.orderFields.map((f) => ({ key: f.key, need: "form" as const })) : c.questions.fields.map((f) => ({ key: f.key, need: f.need }));
  const items: QuestionRow[] = facts.map((f, pos) => {
    const field = byKey.get(f.key)!;
    return {
      ref: { field: f.key }, at: `field.${index.get(f.key)}`, label: field.label.trim(), need: isOrderFormField(field) ? "form" : f.need,
      example: field.example ?? "", hint: field.hint ?? "", pos, of: facts.length,
      ...(field.stage === "before_quote" ? { ifNoAnswer: field.ifNoAnswer === "must_have" ? "must_have" as const : "assume" as const } : {}),
    };
  });
  if (!form) {
    c.questions.extra.forEach((q, n) => items.push({ ref: { extra: n }, at: `stages.${id}.questions.${n}`, label: q, need: "extra", example: "", hint: "", pos: n, of: c.questions.extra.length }));
  }
  const names = new Map(flowView(p).steps.map((s) => [s.id, s.name] as const));
  return { form, items, targets: form ? [] : asks.filter((s) => s !== id).map((s) => ({ id: s, name: names.get(s) ?? s })), total: p.fields.length };
}

/**
 * Something of the flow differs from the standard: a stored flow, step texts, a question budget other than the
 * default, or a question asked in another step than its default one ("Back to the standard flow"; false: "Standard
 * flow").
 */
export function flowStored(p: Pick<FlowViewSource, "flow" | "stages" | "questionBudget"> & { fields?: FlowViewSource["fields"] }): boolean {
  return (p.flow !== undefined && p.flow !== null) || (p.stages !== undefined && p.stages !== null)
    || questionBudgetOf(p) !== QUESTION_BUDGET.default
    || (!!p.fields && movedFields(p.fields, resolveFlow(p.flow)).length > 0);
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
