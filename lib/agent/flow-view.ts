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
  FLOW_CHECK_MESSAGES, resolveFlow, resolveSteps, stepParamsOf, validateFlow, type StepParamsPatch,
} from "@/lib/sales-core/flow";
import { resolveStages, SALES_STAGE_IDS, type SalesStageId } from "@/lib/sales-core/stages";
import { storedFlowSteps } from "./flow-definitions";
import { questionBudgetOf } from "./core/stage";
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
