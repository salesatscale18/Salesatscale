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
 * Pure: no database, no I/O, no channel code.
 */
import { SALES_STAGE_IDS, type SalesStageId } from "./stages";

/** What a step IS in the engine: picks its wording, its variants and its facts. Fixed by the platform. */
export type StepKind =
  | SalesStageId // today's six: "open" | "understand" | "recommend" | "quote_close" | "order_form" | "after"; ids never change
  | "explore_needs" | "size_solution" // later: the Understand split
  | "qualify" | "present" | "book_meeting" | "next_step" // later
  | "custom"; // later

/** Stable for stored rows. Built-in: the kind. Custom (later): "c_" + 8 random chars, never reused in an account. */
export type StepId = string;

/**
 * A condition over the conversation's facts (lib/agent/core/flow-engine.ts `holds`). `{ any: [] }` never holds:
 * that is the done-when of a last step.
 */
export type Cond =
  | { is: "agent_spoke" } // agentMessages > 0
  | { is: "exchanges"; atLeast: number } // agentMessages >= n
  | { is: "facts_known"; of: "before_quote" | readonly string[] } // every listed field has a value
  | { is: "questions_asked"; atLeast: number | "budget" | "ceiling" } // the sum of the _asked_ counts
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

export type FlowStep = {
  id: StepId;
  kind: StepKind;
  on: boolean;
  /** The step is done. Platform-owned for built-in kinds; a company never edits it. */
  doneWhen: Cond;
  /** Platform-only: facts that put the conversation in this step whatever came before. */
  enterWhen?: Cond;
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

export type FlowOutcome = "paid_on_call" | "quote_given" | "meeting_booked" | "handed_over";

export type Flow = { v: 1; outcome: FlowOutcome; steps: readonly FlowStep[] };

/** What a playbook would store (`playbook.flow`): only the company's part. Conditions of built-in kinds are never stored. Not read in phase 1. */
export type StoredFlow = {
  v: 1;
  outcome?: FlowOutcome;
  steps: { id: StepId; kind: StepKind; on?: false; title?: string; goal?: string; guidance?: string; questions?: string[]; finds?: string[] }[];
};

/** The before-quote playbook fields all have a value. */
const B: Cond = { is: "facts_known", of: "before_quote" };
const NEVER: Cond = { any: [] };

/** Done-when and enter-when of today's six stages (lib/agent/core/stage.ts cascade, as conditions). */
const DEFAULT_CONDS: Record<SalesStageId, { doneWhen: Cond; enterWhen?: Cond }> = {
  open: { doneWhen: { is: "agent_spoke" } },
  understand: {
    doneWhen: {
      all: [
        { is: "agent_spoke" },
        {
          any: [
            // The safety ceiling, even after a price question.
            { is: "questions_asked", atLeast: "ceiling" },
            {
              all: [
                // A price question with something missing holds the stage in Understand.
                { not: { is: "price_asked" } },
                {
                  any: [
                    // Nothing missing: after the first exchange. Else at the seller's question budget.
                    { all: [B, { any: [{ is: "questions_asked", atLeast: 1 }, { is: "exchanges", atLeast: 2 }] }] },
                    { all: [{ not: B }, { is: "questions_asked", atLeast: "budget" }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  recommend: { doneWhen: { is: "confirmed", key: "_recommendation_confirmed" } },
  quote_close: {
    doneWhen: { is: "quote", in: ["ready"] },
    // A held quote, or a price question with nothing missing (skips Recommend's check question).
    enterWhen: { any: [{ is: "quote", in: ["awaiting_approval"] }, { all: [{ is: "price_asked" }, B] }] },
  },
  order_form: { doneWhen: { any: [{ is: "order_form", in: ["sent"] }, { is: "order", state: "signed" }, { is: "order", state: "paid" }] } },
  after: { doneWhen: NEVER },
};

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * The default flow: today's six stages in `SALES_STAGE_IDS` order, with today's cascade as conditions. Today no step
 * narrows the tools (each tool checks its own preconditions), so every step allows every action. Frozen.
 */
export const DEFAULT_FLOW: Flow = deepFreeze({
  v: 1,
  outcome: "paid_on_call",
  steps: SALES_STAGE_IDS.map((id): FlowStep => ({ id, kind: id, on: true, ...DEFAULT_CONDS[id], allow: ACTION_IDS })),
});

/**
 * The flow a conversation runs. Total: never throws. Phase 1 does not read `playbook.flow`: it returns `DEFAULT_FLOW`
 * for anything, `undefined` and junk included.
 */
export function resolveFlow(stored: unknown): Flow {
  void stored;
  return DEFAULT_FLOW;
}
