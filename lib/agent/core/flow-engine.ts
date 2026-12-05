/**
 * The flow interpreter (flow engine, phase 1, Dec 2026): which step of a flow (lib/sales-core/flow.ts) a
 * conversation is in, from the same facts deriveStage reads. Pure; nothing is stored: the step is derived on every
 * read, so chat, voice and the Leads list agree by construction.
 *
 * `currentStep` walks the steps that are on from back to front, first hit wins: a step is current when its own
 * `enterWhen` holds or the step before it is done. That is today's cascade ("the latest step the facts prove was
 * reached"): it can jump forward (a price question) and move back (a new quote after the order form). A step's
 * done-when does not require the steps before it to be done; where that matters, the condition says so.
 */
import type { DealFieldValue } from "@/db/schema";
import type { Cond, Flow, FlowStep } from "@/lib/sales-core/flow";
import { priceAsked, pricesAllowed } from "./facts";
import type { StageFacts } from "./stage";

/** What a Cond reads: StageInput reduced to the facts (lib/agent/core/stage.ts). */
export type FlowFacts = StageFacts & {
  /** Agent messages already in the conversation (StageInput.agentMessages). */
  agentMessages: number;
  /** Questions the agent started: the sum of the `_asked_` counts (agentQuestionsAsked). */
  questionsAsked: number;
  /** The seller's question budget (questionBudgetOf). */
  budget: number;
  /** How many before-quote playbook fields have no value yet (missingForQuote). */
  missing: number;
  /** The deal state's fields, reserved keys included. */
  fields: Record<string, DealFieldValue> | null | undefined;
};

/** The facts from values deriveStage already worked out (no re-derivation here). */
export function factsOf(v: StageFacts & {
  agentMessages: number;
  questionsAsked: number;
  budget: number;
  missing: number | readonly unknown[];
  fields: Record<string, DealFieldValue> | null | undefined;
}): FlowFacts {
  return {
    quote: v.quote, orderForm: v.orderForm, signed: v.signed, paid: v.paid,
    agentMessages: v.agentMessages, questionsAsked: v.questionsAsked, budget: v.budget,
    missing: typeof v.missing === "number" ? v.missing : v.missing.length,
    fields: v.fields,
  };
}

const hasValue = (fields: FlowFacts["fields"], key: string) => !!fields?.[key]?.value?.trim();
const isYes = (fields: FlowFacts["fields"], key: string) => fields?.[key]?.value?.trim().toLowerCase() === "yes";

/** Whether a condition holds for these facts. Total: an unknown shape, and the kinds with no fact yet, never hold. */
export function holds(c: Cond, f: FlowFacts): boolean {
  if ("all" in c) return c.all.every((x) => holds(x, f));
  if ("any" in c) return c.any.some((x) => holds(x, f));
  if ("not" in c) return !holds(c.not, f);
  switch (c.is) {
    case "agent_spoke": return f.agentMessages > 0;
    case "exchanges": return f.agentMessages >= c.atLeast;
    case "facts_known": return c.of === "before_quote" ? f.missing === 0 : c.of.every((k) => hasValue(f.fields, k));
    case "questions_asked": {
      const n = c.atLeast === "budget" ? f.budget : c.atLeast;
      return f.questionsAsked >= n;
    }
    case "confirmed": return isYes(f.fields, c.key);
    case "price_asked": return priceAsked(f.fields);
    case "quote": return c.in.includes(f.quote);
    case "order_form": return c.in.includes(f.orderForm);
    case "order": return c.state === "paid" ? f.paid : f.signed;
    // No fact for these yet (later phases).
    case "meeting":
    case "handed_over":
    case "judged_done":
      return false;
    default:
      return false;
  }
}

/**
 * The step the conversation is in: back to front, the first step entered or whose previous step is done; else the
 * first step that is on. A flow has at least one step on (resolveFlow returns DEFAULT_FLOW, all six on).
 */
export function currentStep(flow: Flow, f: FlowFacts): FlowStep {
  const steps = flow.steps.filter((s) => s.on);
  for (let i = steps.length - 1; i > 0; i--) {
    const enter = steps[i].enterWhen;
    if ((enter && holds(enter, f)) || holds(steps[i - 1].doneWhen, f)) return steps[i];
  }
  return steps[0];
}

/**
 * The price gate's step (flow engine phase 2): the step that is on right before the closing step (Quote and close,
 * else Book a meeting), or null when there is none. Recommend in the default flow.
 */
export function priceGateStep(flow: Flow): FlowStep | null {
  const steps = flow.steps.filter((s) => s.on);
  const close = steps.findIndex((s) => s.kind === "quote_close");
  const at = close >= 0 ? close : steps.findIndex((s) => s.kind === "book_meeting");
  return at > 0 ? steps[at - 1]! : null;
}

/**
 * Whether prices may reach the agent (and so the buyer): a flow-level rule. A quote exists (`quoted`), or the buyer
 * asked the price, or the step before the closing step is done (priceGateStep). With Recommend as that step (the
 * default flow) it is today's rule exactly (lib/agent/core/facts.ts pricesAllowed: the recommendation confirmed, the
 * price asked, or a quote). With Recommend off, Understand's done-when (the questions are done) opens them; with both
 * off, Open's (the agent spoke). "Prices only with a quote" (unit_prices_when) is applied by the readers on top.
 */
export function pricesOpenFor(flow: Flow, f: FlowFacts, quoted: boolean): boolean {
  const gate = priceGateStep(flow);
  if (!gate || gate.kind === "recommend") return pricesAllowed(f.fields, quoted);
  return quoted || priceAsked(f.fields) || holds(gate.doneWhen, f);
}
