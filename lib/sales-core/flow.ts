/**
 * The conversation flow as data (flow engine, phase 1, Dec 2026): the steps of a sales conversation, when each one is
 * done and which facts put the conversation straight into a step. WHICH step a conversation is in is picked by the
 * interpreter (lib/agent/core/flow-engine.ts `currentStep`, back to front: the latest step the facts prove was
 * reached); lib/agent/core/stage.ts `deriveStage` runs it over `DEFAULT_FLOW`. The wording of each step stays in the
 * channels, keyed by the step's kind (README.md, "Shared definition vs channel wording").
 *
 * Phase 1: one flow, `DEFAULT_FLOW`, equal to today's six stages and today's stage cascade, byte for byte. There are no
 * templates and no step library beyond the `StepKind` union. `resolveFlow` does NOT read `playbook.flow` yet: it
 * returns `DEFAULT_FLOW` whatever it is given.
 *
 * When a built-in step is done is platform-owned: a company never writes a condition. Later it may set the step's
 * params (toggles and numbers only, `StepParamsByKind`, checked by `validateFlowParams`), from which `doneWhenOf` and
 * `enterWhenOf` build the conditions; the defaults (`DEFAULT_STEP_PARAMS`) give today's cascade.
 *
 * Pure: no database, no I/O, no channel code.
 */
import { resolveStages, SALES_STAGE_IDS, SALES_STAGES, type ResolvedStage, type SalesStageId } from "./stages";

/** What a step IS in the engine: picks its wording, its variants and its facts. Fixed by the platform. */
export type StepKind =
  | SalesStageId // today's six: "open" | "understand" | "recommend" | "quote_close" | "order_form" | "after"; ids never change
  | "explore_needs" | "size_solution" // later: the Understand split
  | "qualify" | "present" | "book_meeting" | "next_step" // later
  | "custom"; // later

/** Stable for stored rows. Built-in: the kind. Custom (later): "c_" + 8 random chars, never reused in an account. */
export type StepId = string;

/**
 * A condition over the conversation's facts (lib/agent/core/flow-engine.ts `holds`). `{ all: [] }` always holds;
 * `{ any: [] }` never does: that is the done-when of a last step.
 */
export type Cond =
  | { is: "agent_spoke" } // agentMessages > 0
  | { is: "exchanges"; atLeast: number } // agentMessages >= n
  | { is: "facts_known"; of: "before_quote" | readonly string[] } // every listed field has a value
  | { is: "questions_asked"; atLeast: number | "budget" } // the sum of the _asked_ counts; "budget": the seller's question budget
  | { is: "confirmed"; key: string } // a reserved deal-state key is "yes"
  | { is: "price_asked" }
  | { is: "quote"; in: readonly ("none" | "awaiting_approval" | "ready")[] }
  | { is: "order_form"; in: readonly ("none" | "sent" | "outdated")[] }
  | { is: "order"; state: "signed" | "paid" }
  | { is: "meeting"; state: "booked" } // later: no fact yet, never holds in phase 1
  | { is: "handed_over" } // later: no fact yet, never holds in phase 1
  | { is: "judged_done"; maxTurns: number } // custom steps only (later): never holds in phase 1
  | { all: readonly Cond[] }
  | { any: readonly Cond[] }
  | { not: Cond };

/** What a flow as a whole may offer the agent (later: narrows the tool list per flow, never a per-turn gate). */
export const ACTION_IDS = [
  "unit_prices", "recommend_set", "make_quote", "offer_discount", "send_order_form", "book_meeting", "hand_over", "ask_team",
] as const;
export type ActionId = (typeof ACTION_IDS)[number];

// ---- Step params: what a company may later set for a built-in step (toggles and numbers only) ----

/** Limits of the number params (questions: the range of the seller's question budget's ceiling, lib/agent/core/stage.ts). */
export const FLOW_PARAM_LIMITS = { questions: { min: 1, max: 6 }, exchanges: { min: 1, max: 6 } } as const;

export type UnderstandParams = {
  /**
   * Nothing missing for the quote ends the step early (after `questionsWhenNothingMissing` agent questions or
   * `exchangesWhenNothingMissing` agent messages). Off: only `afterQuestions` (and the ceiling) end it.
   */
  factsKnown: boolean;
  /** Agent questions after which the step ends with facts still missing: a number, or the seller's question budget. */
  afterQuestions: number | "budget";
  /** The safety ceiling: after this many agent questions the step ends, whatever else (even after a price question). */
  ceiling: number;
  /** With nothing missing: the step ends after this many agent questions… */
  questionsWhenNothingMissing: number;
  /** …or after this many agent messages. */
  exchangesWhenNothingMissing: number;
};
export type RecommendParams = {
  /**
   * Done when the buyer confirmed the recommended set (`_recommendation_confirmed`). Only `true` in phase 1: "done
   * without the buyer's yes" needs a "recommendation given" fact that both channels record (TODO phase 2).
   */
  buyerConfirmed: true;
};
export type QuoteCloseParams = {
  /** A price question with nothing missing for the quote enters Quote and close at once (skips Recommend's check). */
  enterOnPriceAsked: boolean;
};
/** No params: the step ends on a fact of its own (the agent spoke) or on the artifacts (quote, form, order). */
export type NoParams = Record<string, never>;

export type StepParamsByKind = {
  open: NoParams;
  understand: UnderstandParams;
  recommend: RecommendParams;
  quote_close: QuoteCloseParams;
  order_form: NoParams;
  after: NoParams;
};
/** A built-in step's params, partial: only what differs from the kind's defaults. */
export type StepParamsPatch = { [K in SalesStageId]: Partial<StepParamsByKind[K]> }[SalesStageId];

/**
 * The defaults: exactly today's stage cascade (lib/agent/core/stage.ts before the flow engine): the ceiling of 6
 * (QUESTION_CEILING, a test pins it), the seller's budget, and "nothing missing: one question or two exchanges".
 */
export const DEFAULT_STEP_PARAMS: { readonly [K in SalesStageId]: Readonly<StepParamsByKind[K]> } = deepFreeze({
  open: {},
  understand: { factsKnown: true, afterQuestions: "budget", ceiling: 6, questionsWhenNothingMissing: 1, exchangesWhenNothingMissing: 2 },
  recommend: { buyerConfirmed: true },
  quote_close: { enterOnPriceAsked: true },
  order_form: {},
  after: {},
});

export type FlowStep = {
  id: StepId;
  kind: StepKind;
  on: boolean;
  /** The step is done. Built by the platform from the step's params (`doneWhenOf`); a company never writes it. */
  doneWhen: Cond;
  /** Facts that put the conversation in this step whatever came before (`enterWhenOf`). */
  enterWhen?: Cond;
  /** What differs from the kind's default params (none in DEFAULT_FLOW). */
  params?: StepParamsPatch;
  /** Shown and edited by the company (today's StageOverride; stages.ts). Absent: the default of the kind. */
  title?: string;
  goal?: string;
  guidance?: string;
  questions?: string[];
  /** Field keys this step finds out (later; today "before_quote" is implied by the kind). */
  finds?: string[];
  /** Actions this step offers. Not read in phase 1. */
  allow: readonly ActionId[];
};

/**
 * How the conversation ends. `next_meeting_other_person`: the decision moves up the chain on the buyer's side, and the
 * goal is a next meeting with that other person; its reporting phase is "meeting", as for `meeting_booked`. Only
 * `paid_on_call` has a flow in phase 1; the others are type values with no mechanism yet.
 */
export type FlowOutcome = "paid_on_call" | "quote_given" | "meeting_booked" | "handed_over" | "next_meeting_other_person";

export type Flow = { v: 1; outcome: FlowOutcome; steps: readonly FlowStep[] };

/** What a playbook would store (`playbook.flow`): only the company's part. Conditions are never stored. Not read in phase 1. */
export type StoredFlow = {
  v: 1;
  outcome?: FlowOutcome;
  steps: {
    id: StepId; kind: StepKind; on?: false; title?: string; goal?: string; guidance?: string; questions?: string[]; finds?: string[];
    /** Toggles and numbers only (`StepParamsByKind`), never a condition. */
    params?: StepParamsPatch;
  }[];
};

const isBuiltIn = (kind: unknown): kind is SalesStageId => (SALES_STAGE_IDS as readonly unknown[]).includes(kind);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const intIn = (v: unknown, r: { min: number; max: number }) => typeof v === "number" && Number.isInteger(v) && v >= r.min && v <= r.max;

/** How each param is checked: a boolean, `true` only, or a whole number in a range ("budget" allowed where said). */
type ParamCheck = { bool: true } | { onlyTrue: true } | { int: { min: number; max: number }; budget?: true };
const PARAM_CHECKS: { readonly [K in SalesStageId]: { readonly [P in keyof StepParamsByKind[K]]-?: ParamCheck } } = {
  open: {},
  understand: {
    factsKnown: { bool: true },
    afterQuestions: { int: FLOW_PARAM_LIMITS.questions, budget: true },
    ceiling: { int: FLOW_PARAM_LIMITS.questions },
    questionsWhenNothingMissing: { int: FLOW_PARAM_LIMITS.questions },
    exchangesWhenNothingMissing: { int: FLOW_PARAM_LIMITS.exchanges },
  },
  recommend: { buyerConfirmed: { onlyTrue: true } },
  quote_close: { enterOnPriceAsked: { bool: true } },
  order_form: {},
  after: {},
};

const passes = (c: ParamCheck, v: unknown) =>
  "bool" in c ? typeof v === "boolean" : "onlyTrue" in c ? v === true : (c.budget === true && v === "budget") || intIn(v, c.int);

/** A built-in kind's full params: the defaults, with each valid given param over them. Total: junk keeps the default. */
export function stepParamsOf<K extends SalesStageId>(kind: K, given?: unknown): StepParamsByKind[K] {
  const out: Record<string, unknown> = { ...DEFAULT_STEP_PARAMS[kind] };
  const checks: Record<string, ParamCheck> = PARAM_CHECKS[kind];
  for (const k of Object.keys(checks)) {
    try {
      if (isObj(given) && Object.hasOwn(given, k) && passes(checks[k], given[k])) out[k] = given[k];
    } catch {
      // A throwing getter keeps the default.
    }
  }
  return out as StepParamsByKind[K];
}

/**
 * Errors of a step's stored params, keyed by param name (empty: valid). Absent is fine; unknown params, and any param
 * on a kind without params, are errors. Phase 1 stores none; this is for the editor (phase 2).
 */
export function validateFlowParams(kind: StepKind, given: unknown): Record<string, string> {
  if (given === undefined) return {};
  if (!isObj(given)) return { params: "must be an object" };
  const checks: Record<string, ParamCheck> = isBuiltIn(kind) ? PARAM_CHECKS[kind] : {};
  const errors: Record<string, string> = {};
  for (const [k, v] of Object.entries(given)) {
    const c = Object.hasOwn(checks, k) ? checks[k] : undefined;
    if (!c) errors[k] = "unknown";
    else if (!passes(c, v)) {
      errors[k] = "bool" in c ? "must be true or false" : "onlyTrue" in c ? "must be true"
        : `must be a whole number from ${c.int.min} to ${c.int.max}${c.budget ? ", or \"budget\"" : ""}`;
    }
  }
  if (kind === "understand" && Object.keys(errors).length === 0) {
    const p = stepParamsOf("understand", given);
    if (typeof p.afterQuestions === "number" && p.afterQuestions > p.ceiling) errors.afterQuestions = "must not be above the ceiling";
  }
  return errors;
}

/** The before-quote playbook fields all have a value. */
const B: Cond = { is: "facts_known", of: "before_quote" };
const NEVER: Cond = { any: [] };

/**
 * When a step is done, built from its params (the defaults where not given or not valid). Kinds with no definition yet
 * (the later ones) are never done in phase 1. Pure and total.
 */
export function doneWhenOf(kind: StepKind, params?: StepParamsPatch): Cond {
  if (!isBuiltIn(kind)) return NEVER;
  switch (kind) {
    case "open":
      return { is: "agent_spoke" };
    case "understand": {
      const p = stepParamsOf("understand", params);
      const spent: Cond = { is: "questions_asked", atLeast: p.afterQuestions };
      const early: Cond = {
        all: [B, { any: [{ is: "questions_asked", atLeast: p.questionsWhenNothingMissing }, { is: "exchanges", atLeast: p.exchangesWhenNothingMissing }] }],
      };
      return {
        all: [
          { is: "agent_spoke" },
          {
            any: [
              // The safety ceiling, even after a price question.
              { is: "questions_asked", atLeast: p.ceiling },
              {
                all: [
                  // A price question with something missing holds the step (its price-step wording).
                  { not: { is: "price_asked" } },
                  // Nothing missing: early. Else once the question count is spent.
                  p.factsKnown ? { any: [early, { all: [{ not: B }, spent] }] } : spent,
                ],
              },
            ],
          },
        ],
      };
    }
    case "recommend":
      return { is: "confirmed", key: "_recommendation_confirmed" };
    case "quote_close":
      return { is: "quote", in: ["ready"] };
    case "order_form":
      // The form for the current quote is out, or an order exists (an outdated form does not count).
      return { any: [{ is: "order_form", in: ["sent"] }, { is: "order", state: "signed" }, { is: "order", state: "paid" }] };
    case "after":
      return NEVER; // the last step
  }
}

/** Facts that put the conversation in a step whatever came before, built from its params; none for most kinds. */
export function enterWhenOf(kind: StepKind, params?: StepParamsPatch): Cond | undefined {
  if (kind !== "quote_close") return undefined;
  const p = stepParamsOf("quote_close", params);
  // A held quote is an artifact: it always enters the step. A price question with nothing missing, when on.
  const held: Cond = { is: "quote", in: ["awaiting_approval"] };
  return p.enterOnPriceAsked ? { any: [held, { all: [{ is: "price_asked" }, B] }] } : held;
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * The default flow: today's six stages in `SALES_STAGE_IDS` order, the conditions built from the default params, which
 * give exactly today's cascade. Today no step narrows the tools (each tool checks its own preconditions), so every
 * step allows every action. Frozen.
 */
export const DEFAULT_FLOW: Flow = deepFreeze({
  v: 1,
  outcome: "paid_on_call",
  steps: SALES_STAGE_IDS.map((id): FlowStep => {
    const enterWhen = enterWhenOf(id);
    return { id, kind: id, on: true, doneWhen: doneWhenOf(id), ...(enterWhen ? { enterWhen } : {}), allow: ACTION_IDS };
  }),
});

/**
 * The flow a conversation runs. Total: never throws. Phase 1 does not read `playbook.flow` (nor any stored params): it
 * returns `DEFAULT_FLOW` for anything, `undefined` and junk included.
 */
export function resolveFlow(stored: unknown): Flow {
  void stored;
  return DEFAULT_FLOW;
}

// ---- The steps as a conversation uses them (flow engine, phase 2): numbered by position, with their texts ----

/**
 * The default title and goal of each built-in kind, from the stage definitions (stages.ts SALES_STAGES). No new kinds
 * yet: a kind not built has no default text.
 */
export const STEP_DEFAULTS: { readonly [K in SalesStageId]: { readonly title: string; readonly goal: string } } = deepFreeze(
  Object.fromEntries(SALES_STAGES.map((s) => [s.id, { title: s.title, goal: s.goal }])) as { [K in SalesStageId]: { title: string; goal: string } },
);

/**
 * A step as a conversation uses it: a resolved stage (stages.ts `ResolvedStage`) plus its kind, numbered by its place
 * among the steps that are on. `label` is "<number> <the company's title>", `defaultLabel` "<number> <the kind's
 * default title>" (what a stage block's header shows before a channel applies the company's definitions).
 */
export type ResolvedStep = Omit<ResolvedStage, "id"> & { readonly id: StepId; readonly kind: StepKind };

/**
 * The steps of a flow that are on, in order, numbered 1.. by position, with their texts: for a built-in step (id equal
 * to its kind) the stage definitions with the company's overrides (`resolveStages(stages)`), else the step's own
 * texts. For `DEFAULT_FLOW` it equals `resolveStages(stages)` item for item, plus `kind`. Total: never throws; a flow
 * with no step on, or that cannot be read, gives the default flow's steps.
 */
export function resolveSteps(flow: Flow, stages: unknown): ResolvedStep[] {
  const resolved = resolveStages(stages);
  let steps: readonly FlowStep[] = [];
  try {
    if (Array.isArray(flow?.steps)) steps = flow.steps.filter((s) => isObj(s) && s.on === true);
  } catch {
    steps = [];
  }
  if (!steps.length) steps = DEFAULT_FLOW.steps;
  return steps.map((s, i): ResolvedStep => {
    const number = i + 1;
    const stage = isBuiltIn(s.kind) && s.id === s.kind ? resolved.find((r) => r.id === s.kind) : undefined;
    if (stage) {
      return { ...stage, id: s.id, kind: s.kind, number, label: `${number} ${stage.title}`, defaultLabel: `${number} ${STEP_DEFAULTS[stage.id].title}` };
    }
    // A step with no stage definition (a later kind): its own texts, else its id.
    const title = typeof s.title === "string" && s.title.trim() ? s.title.trim() : String(s.id);
    const goal = typeof s.goal === "string" ? s.goal.trim() : "";
    const questions = Array.isArray(s.questions) ? s.questions.filter((q): q is string => typeof q === "string").map((q) => q.trim()) : [];
    return {
      id: String(s.id), kind: s.kind, number, title, label: `${number} ${title}`, defaultLabel: `${number} ${title}`, goal, questions,
      overridden: { title: false, goal: false, questions: false },
    };
  });
}
