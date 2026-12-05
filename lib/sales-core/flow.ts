/**
 * The conversation flow as data (flow engine, phase 1, Dec 2026): the steps of a sales conversation, when each one is
 * done and which facts put the conversation straight into a step. WHICH step a conversation is in is picked by the
 * interpreter (lib/agent/core/flow-engine.ts `currentStep`, back to front: the latest step the facts prove was
 * reached); lib/agent/core/stage.ts `deriveStage` runs it over the version's flow (`resolveFlow`). The wording of each step stays in the
 * channels, keyed by the step's kind (README.md, "Shared definition vs channel wording").
 *
 * Phase 1: one flow, `DEFAULT_FLOW`, equal to today's six stages and today's stage cascade, byte for byte. There are no
 * templates and no step library beyond the `StepKind` union. Phase 2 (push 2b): `resolveFlow` reads `playbook.flow`:
 * a stored flow that passes the flow check (`validateFlow`) is built from its steps and params; anything else, and a
 * flow equal to the standard one, is `DEFAULT_FLOW` as a whole.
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
  /**
   * …or after this many agent messages (StageInput.agentMessages: the fixed opener counts). Not given: follows
   * `questionsWhenNothingMissing` (N + 1, `exchangesForQuestions`; stepParamsOf).
   */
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

/** What a playbook stores (`playbook.flow`): only the company's part. Conditions are never stored. Read through `resolveFlow`. */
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

/**
 * Understand's exchanges rule tied to "ask at least N questions": with nothing missing, the step also ends after
 * N + 1 agent messages (the fixed opener plus N replies, so the agent had N replies to ask its N questions). The
 * default pair (1 question, 2 exchanges) already follows it.
 */
export const exchangesForQuestions = (questions: number): number => questions + 1;

/**
 * A built-in kind's full params: the defaults, with each valid given param over them. Total: junk keeps the default.
 * Understand: when `questionsWhenNothingMissing` is given (valid) and `exchangesWhenNothingMissing` is not, the
 * exchanges follow the questions (`exchangesForQuestions`), so the N a company sets decides; an explicit valid
 * `exchangesWhenNothingMissing` wins. The one place this is derived: chat and voice both read it (doneWhenOf).
 */
export function stepParamsOf<K extends SalesStageId>(kind: K, given?: unknown): StepParamsByKind[K] {
  const out: Record<string, unknown> = { ...DEFAULT_STEP_PARAMS[kind] };
  const checks: Record<string, ParamCheck> = PARAM_CHECKS[kind];
  const set = new Set<string>();
  for (const k of Object.keys(checks)) {
    try {
      if (isObj(given) && Object.hasOwn(given, k) && passes(checks[k], given[k])) {
        out[k] = given[k];
        set.add(k);
      }
    } catch {
      // A throwing getter keeps the default.
    }
  }
  if (kind === "understand" && set.has("questionsWhenNothingMissing") && !set.has("exchangesWhenNothingMissing")) {
    out.exchangesWhenNothingMissing = exchangesForQuestions(out.questionsWhenNothingMissing as number);
  }
  return out as StepParamsByKind[K];
}

/**
 * Errors of a step's stored params, keyed by param name (empty: valid). Absent is fine; unknown params, and any param
 * on a kind without params, are errors. Used by the flow check (validateFlow), which also refuses the params not exposed yet.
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
 * What a step's done-when depends on outside its own params: the flow's Quote step. `hasQuote` (default true): the
 * flow has a Quote step that is on; `quoteOnPriceAsked` (default true): that step is entered on a price question with
 * nothing missing (its `enterOnPriceAsked`).
 */
export type DoneWhenContext = { hasQuote?: boolean; quoteOnPriceAsked?: boolean };

/**
 * When a step is done, built from its params (the defaults where not given or not valid) and the flow around it
 * (`ctx`). Kinds with no definition yet (the later ones) are never done. Pure and total.
 *
 * Understand's price hold: a price question with something missing holds the step (its price-step wording) until
 * nothing is missing; a price question with nothing missing is Quote's to take (its enterWhen). When Quote does not
 * take it (`quoteOnPriceAsked` false), the hold applies only while something is missing, so the step still ends;
 * with no Quote step there is no hold. The default (both true) keeps today's condition, byte for byte.
 */
export function doneWhenOf(kind: StepKind, params?: StepParamsPatch, ctx: DoneWhenContext = {}): Cond {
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
                  ...priceHold(ctx),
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

/** Understand's price hold for the flow around it (see doneWhenOf). */
function priceHold(ctx: DoneWhenContext): Cond[] {
  if (ctx.hasQuote === false) return [];
  if (ctx.quoteOnPriceAsked === false) return [{ not: { all: [{ is: "price_asked" }, { not: B }] } }];
  return [{ not: { is: "price_asked" } }];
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

/** Resolved flows by stored value: a playbook's flow is resolved on every derivation (the Leads list: once per lead). */
const RESOLVED = new WeakMap<object, Flow>();

/**
 * The flow a conversation runs (`playbook.flow`, as stored). Total: never throws. A stored flow that passes the flow
 * check (`validateFlow`, read on its own: the sales settings and stage texts are checked when it is saved) is built
 * from its steps: which are on, their order, and each step's conditions from its params (`doneWhenOf`, `enterWhenOf`,
 * with the flow around it). Anything else is `DEFAULT_FLOW` as a whole, never half applied: absent, junk, a flow the
 * check refuses, and a flow equal to the standard one (`resolveFlow` then returns `DEFAULT_FLOW` itself). Understand's
 * `afterQuestions` is never read from a stored flow: it is the playbook's question budget (`questionBudget`), one
 * value; the save writes a number given there into `questionBudget` (lib/agent/playbook-save.ts saveDraftFlow).
 */
export function resolveFlow(stored: unknown): Flow {
  if (typeof stored !== "object" || stored === null) return DEFAULT_FLOW;
  try {
    const hit = RESOLVED.get(stored);
    if (hit) return hit;
  } catch {
    return DEFAULT_FLOW;
  }
  let flow = DEFAULT_FLOW;
  try {
    const r = validateFlow(stored);
    if (r.ok && r.value) flow = buildFlow(r.value);
  } catch {
    flow = DEFAULT_FLOW;
  }
  try {
    RESOLVED.set(stored, flow);
  } catch {
    // Not cacheable: resolved again next time.
  }
  return flow;
}

/** A checked stored flow (validateFlow's value: built-in steps only) as a Flow. Frozen. */
function buildFlow(value: StoredFlow): Flow {
  const quote = value.steps.find((s) => s.kind === "quote_close");
  const hasQuote = !!quote && quote.on !== false;
  const ctx: DoneWhenContext = { hasQuote, quoteOnPriceAsked: hasQuote && stepParamsOf("quote_close", quote?.params).enterOnPriceAsked };
  return deepFreeze({
    v: 1,
    outcome: value.outcome ?? "paid_on_call",
    steps: value.steps.map((s): FlowStep => {
      const enterWhen = enterWhenOf(s.kind, s.params);
      return {
        id: s.id, kind: s.kind, on: s.on !== false, doneWhen: doneWhenOf(s.kind, s.params, ctx), ...(enterWhen ? { enterWhen } : {}),
        ...(s.params ? { params: s.params } : {}), allow: ACTION_IDS,
      };
    }),
  });
}

/** Whether a step of this kind is on in the flow. */
export const stepOn = (flow: Flow, kind: StepKind): boolean => flow.steps.some((s) => s.kind === kind && s.on);

/**
 * A named variant of a step's text (StageResult.step.variant), so a channel can key its wording on kind + variant
 * instead of matching sentences. Absent: the step's usual texts (every text of the default flow).
 * - `recommend_off`: Understand in a flow with Recommend off (its questions lead to the quote, not to a recommendation).
 * - `questions_done`: Quote and close with no quote yet, reached with neither a confirmed recommendation nor a price
 *   question (the step before it ended: the questions are done).
 */
export type StepVariant = "recommend_off" | "questions_done";

/**
 * The flow map sentence (flow engine phase 2, W5) for a prompt's "How a sale runs": "A sale usually goes: <title 1>,
 * <title 2>, …." with the company's step titles as written (resolveSteps' titles; no case change: a name keeps its
 * capitals, proper nouns and acronyms included, as the step header shows it). Null when the steps are the standard
 * six in the standard order, renamed or not (the names already show in each step's header), so the default prompt
 * stays byte-identical. Pure.
 */
export function flowMapSentence(steps: readonly Pick<ResolvedStep, "id" | "title">[]): string | null {
  if (!steps.length) return null;
  if (steps.length === SALES_STAGE_IDS.length && steps.every((s, i) => s.id === SALES_STAGE_IDS[i])) return null;
  return `A sale usually goes: ${steps.map((s) => s.title).join(", ")}.`;
}

// ---- The flow check (flow engine, phase 2): what a company may store as `playbook.flow` ----

/** Every step kind, in the order of the `StepKind` union. */
export const STEP_KINDS = [
  ...SALES_STAGE_IDS, "explore_needs", "size_solution", "qualify", "present", "book_meeting", "next_step", "custom",
] as const satisfies readonly StepKind[];
/** Every way a conversation can end, in the order of the `FlowOutcome` union. */
export const FLOW_OUTCOMES = ["paid_on_call", "quote_given", "meeting_booked", "handed_over", "next_meeting_other_person"] as const satisfies readonly FlowOutcome[];

/** What the company sees when the flow check refuses a flow, or notes something about it. Plain words, one place. */
export const FLOW_CHECK_MESSAGES = {
  unreadable: "This flow could not be read. Start again from the standard flow.",
  unknownStep: "This step is not known.",
  stepTwice: "A step appears twice.",
  stepNotYet: "This step is not available yet.",
  openFirst: "Open is always the first step.",
  closingLast: "Quote, Order form and After always come last, in this order.",
  orderNotYet: "Changing the order of these steps is not available yet.",
  orderFormNeedsQuote: "Order form needs the Quote step.",
  afterNeedsOrderForm: "After needs the Order form step.",
  paidOnCallNeeds: "To take the order on the call, the flow needs Quote, Order form and After.",
  outcomeNotYet: "This way to end a conversation is not available yet.",
  wholeNumber: (min: number, max: number) => `Enter a whole number from ${min} to ${max}.`,
  settingNotYet: "This setting is not available yet.",
  quoteOnlyNeedsQuote: "'Only with a quote' needs a Quote step. Change it under Prices and quote, or choose a way to end that includes a quote.",
  sameName: "Two steps have the same name.",
  noteNoQuestions: "The agent will ask only what the quote needs, then quote.",
  noteNoRecommend: "Prices open when the questions are done, or when the buyer asks.",
} as const;

/**
 * What the flow check compares a flow with: the playbook's sales settings (`settings`, as stored) and its stage texts
 * (`stages`, as stored), read defensively.
 */
export type FlowCheckContext = { settings?: unknown; stages?: unknown };

/**
 * The result of the flow check. Errors stop the save; notes are shown and do not. Errors are keyed `_` (the whole
 * value), `outcome`, `steps.<id>` or `steps.<id>.<param or field>`. `value` is what to store: the steps with only what
 * differs from the default (`on: false`, the params that differ), or undefined when the flow equals the standard flow
 * (stored as absent). `questionBudget`: Understand's number of questions when one was given (`afterQuestions` as a
 * number): never kept in the flow, it is the playbook's question budget, which the save writes.
 */
export type FlowCheck =
  | { ok: true; value: StoredFlow | undefined; notes: string[]; questionBudget?: number }
  | { ok: false; errors: Record<string, string>; notes: string[] };

const FLOW_KEYS = new Set(["v", "outcome", "steps"]);
const STORED_STEP_KEYS = new Set(["id", "kind", "on", "params"]);
/** Texts a stored step may hold later (new kinds); a built-in step's texts live in `stages` (stages.ts). */
const STEP_TEXT_KEYS = new Set(["title", "goal", "guidance", "questions", "finds"]);
/**
 * Params refused for now (the owner exposes three first: Understand's number of questions and "ask at least N even
 * when nothing is missing", and Quote's entry on a price question). The others would change what the stage block says
 * or need wording first.
 */
const PARAMS_NOT_YET: { readonly [K in SalesStageId]?: readonly string[] } = { understand: ["factsKnown", "ceiling", "exchangesWhenNothingMissing"] };

/**
 * Understand's number of questions (`afterQuestions`) is the playbook's question budget (`questionBudget`, 2 to 6;
 * lib/agent/core/stage.ts QUESTION_BUDGET, a test pins it): one value. The flow never stores it; the check returns it
 * as `questionBudget` for the save to write.
 */
export const FLOW_QUESTION_BUDGET = { min: 2, max: 6 } as const;

/**
 * Whether `unit_prices_when: with_quote_only` (sales settings) can work with a stored flow: it needs a Quote step that
 * is on. Read leniently: no stored flow, or no readable list of steps, is the standard flow (it has a Quote step).
 * Returns the problem's message, or null. Checked on the flow save and on the sales settings save.
 */
export function quoteOnlyProblem(storedFlow: unknown, settings: unknown): string | null {
  let quoteOnly = false;
  let hasQuote = true;
  try {
    quoteOnly = isObj(settings) && settings.unit_prices_when === "with_quote_only";
    const steps = isObj(storedFlow) ? storedFlow.steps : undefined;
    if (Array.isArray(steps)) hasQuote = steps.some((s) => isObj(s) && s.kind === "quote_close" && s.on !== false);
  } catch {
    return null;
  }
  return quoteOnly && !hasQuote ? FLOW_CHECK_MESSAGES.quoteOnlyNeedsQuote : null;
}

/**
 * The flow check: whether `stored` may be saved as a playbook's `flow` (absent: fine, the standard flow). Pure and
 * total (never throws). The value is `{ v: 1, outcome?, steps }`, the full ordered list of the steps, each
 * `{ id, kind, on?, params? }`.
 *
 * Phase 2: only today's six steps and the ending "paid on the call" are built. Open first; Understand and Recommend
 * may be off (in their own order); Quote, Order form and After last, in order and on. Params: the three the owner
 * exposed first (Understand's `afterQuestions`, the question budget, 2 to 6, and `questionsWhenNothingMissing`;
 * Quote's `enterOnPriceAsked`); the others (`ceiling`, `exchangesWhenNothingMissing`, `factsKnown`, Recommend's
 * `buyerConfirmed`) may only hold their default. The kinds and endings not built yet, texts on a step (a built-in
 * step's texts live in `stages`) and reordering are refused.
 */
export function validateFlow(stored: unknown, ctx: FlowCheckContext = {}): FlowCheck {
  const M = FLOW_CHECK_MESSAGES;
  if (stored === undefined || stored === null) return { ok: true, value: undefined, notes: [] };
  try {
    return checkFlow(stored, ctx);
  } catch {
    return { ok: false, errors: { _: M.unreadable }, notes: [] };
  }
}

function checkFlow(stored: unknown, ctx: FlowCheckContext): FlowCheck {
  const M = FLOW_CHECK_MESSAGES;
  const unreadable: FlowCheck = { ok: false, errors: { _: M.unreadable }, notes: [] };
  if (!isObj(stored) || stored.v !== 1 || !Array.isArray(stored.steps) || Object.keys(stored).some((k) => !FLOW_KEYS.has(k))) return unreadable;
  const errors: Record<string, string> = {};
  const add = (k: string, msg: string) => {
    if (!Object.hasOwn(errors, k)) errors[k] = msg;
  };

  // The ending.
  const outcome = stored.outcome === undefined ? "paid_on_call" : stored.outcome;
  if (!(FLOW_OUTCOMES as readonly unknown[]).includes(outcome)) add("outcome", M.unreadable);
  else if (outcome !== "paid_on_call") add("outcome", M.outcomeNotYet);

  // Each step: its shape, its kind, its params.
  type Step = { id: SalesStageId; on: boolean; params?: Record<string, unknown> };
  const steps: Step[] = [];
  let questionBudget: number | undefined;
  const seen = new Set<string>();
  let readable = true;
  for (const raw of stored.steps as unknown[]) {
    if (!isObj(raw) || typeof raw.id !== "string" || !raw.id.trim() || typeof raw.kind !== "string") {
      add("_", M.unreadable);
      readable = false;
      continue;
    }
    const id = raw.id;
    const key = `steps.${id}`;
    if (seen.has(id) || seen.has(raw.kind)) {
      add(key, M.stepTwice);
      readable = false;
      continue;
    }
    seen.add(id);
    seen.add(raw.kind);
    if (!(STEP_KINDS as readonly string[]).includes(raw.kind)) {
      add(key, M.unknownStep);
      readable = false;
      continue;
    }
    if (!isBuiltIn(raw.kind)) {
      add(key, M.stepNotYet);
      readable = false;
      continue;
    }
    if (id !== raw.kind) {
      add(key, M.unknownStep);
      readable = false;
      continue;
    }
    for (const k of Object.keys(raw)) {
      if (STORED_STEP_KEYS.has(k)) continue;
      add(STEP_TEXT_KEYS.has(k) ? `${key}.${k}` : key, STEP_TEXT_KEYS.has(k) ? M.settingNotYet : M.unreadable);
    }
    if (raw.on !== undefined && typeof raw.on !== "boolean") add(key, M.unreadable);
    const kind = raw.kind;
    let params: Record<string, unknown> | undefined;
    if (raw.params !== undefined) {
      const perr = validateFlowParams(kind, raw.params);
      if (perr.params) add(key, M.unreadable);
      else {
        for (const [p, msg] of Object.entries(perr)) {
          const check = (PARAM_CHECKS[kind] as Record<string, ParamCheck>)[p];
          const range = kind === "understand" && p === "afterQuestions" ? FLOW_QUESTION_BUDGET : check && "int" in check ? check.int : null;
          add(`${key}.${p}`, range && msg.startsWith("must be a whole number") ? M.wholeNumber(range.min, range.max) : msg === "must be true or false" ? M.unreadable : M.settingNotYet);
        }
        // Understand's number of questions is the question budget (one value): a whole number from 2 to 6, returned
        // for the save to write, never kept in the flow.
        const given = raw.params as Record<string, unknown>;
        if (kind === "understand" && Object.hasOwn(given, "afterQuestions") && !Object.hasOwn(perr, "afterQuestions") && typeof given.afterQuestions === "number") {
          const n = given.afterQuestions;
          if (n < FLOW_QUESTION_BUDGET.min || n > FLOW_QUESTION_BUDGET.max) add(`${key}.afterQuestions`, M.wholeNumber(FLOW_QUESTION_BUDGET.min, FLOW_QUESTION_BUDGET.max));
          else questionBudget = n;
        }
        // Only what differs from the default is kept; a param refused for now may not differ.
        const defaults = DEFAULT_STEP_PARAMS[kind] as Record<string, unknown>;
        // Understand's exchanges follow its questions (stepParamsOf): the tied value counts as the default too.
        const tied = kind === "understand" ? exchangesForQuestions(stepParamsOf("understand", { questionsWhenNothingMissing: given.questionsWhenNothingMissing }).questionsWhenNothingMissing) : undefined;
        const isDefault = (p: string, v: unknown) => v === defaults[p] || (p === "exchangesWhenNothingMissing" && v === tied);
        const differ = Object.entries(given).filter(([p, v]) => !Object.hasOwn(perr, p) && !isDefault(p, v) && !(kind === "understand" && p === "afterQuestions"));
        for (const [p] of differ) if (PARAMS_NOT_YET[kind]?.includes(p)) add(`${key}.${p}`, M.settingNotYet);
        if (differ.length) params = Object.fromEntries(differ);
      }
    }
    steps.push({ id: kind, on: raw.on !== false, ...(params ? { params } : {}) });
  }

  // The order and which steps are on (only once every step could be read).
  if (readable) {
    const ids = steps.map((s) => s.id);
    const on = (id: SalesStageId) => steps.find((s) => s.id === id)?.on === true;
    if (SALES_STAGE_IDS.some((id) => !ids.includes(id))) add("_", M.unreadable);
    else {
      if (ids[0] !== "open" || !on("open")) add("steps.open", M.openFirst);
      if (ids.slice(3).join() !== "quote_close,order_form,after") add("steps.quote_close", M.closingLast);
      else if (ids[0] === "open" && ids.slice(1, 3).join() !== "understand,recommend") add("steps.recommend", M.orderNotYet);
      if (on("order_form") && !on("quote_close")) add("steps.order_form", M.orderFormNeedsQuote);
      if (on("after") && !on("order_form")) add("steps.after", M.afterNeedsOrderForm);
      if (outcome === "paid_on_call" && !(on("quote_close") && on("order_form") && on("after"))) add("outcome", M.paidOnCallNeeds);
      const priceProblem = quoteOnlyProblem({ steps: steps.map((s) => ({ kind: s.id, on: s.on })) }, ctx.settings);
      if (priceProblem) add("_", priceProblem);
      // No two steps that are on share a name (the company's names live in `stages`).
      const names = new Map<string, string>();
      const flow: Flow = { ...DEFAULT_FLOW, steps: steps.map((s) => ({ ...DEFAULT_FLOW.steps.find((d) => d.id === s.id)!, on: s.on })) };
      for (const s of resolveSteps(flow, ctx.stages)) {
        const name = s.title.trim().toLowerCase();
        if (names.has(name)) add(`steps.${s.id}`, M.sameName);
        else names.set(name, s.id);
      }
    }
  }

  const notes: string[] = [];
  if (readable && steps.length) {
    const off = (id: SalesStageId) => steps.find((s) => s.id === id)?.on === false;
    if (off("understand") && off("recommend")) notes.push(FLOW_CHECK_MESSAGES.noteNoQuestions);
    else if (off("recommend")) notes.push(FLOW_CHECK_MESSAGES.noteNoRecommend);
  }
  if (Object.keys(errors).length) return { ok: false, errors, notes };
  const budget = questionBudget !== undefined ? { questionBudget } : {};
  // Equal to the standard flow: stored as absent.
  if (steps.every((s) => s.on && !s.params)) return { ok: true, value: undefined, notes, ...budget };
  return {
    ok: true,
    value: { v: 1, steps: steps.map((s) => ({ id: s.id, kind: s.id, ...(s.on ? {} : { on: false as const }), ...(s.params ? { params: s.params as StepParamsPatch } : {}) })) },
    notes,
    ...budget,
  };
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
