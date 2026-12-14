/**
 * The conversation stage as the seller sees it (P11, canvas: LeadStage): the
 * steps of the stepper, worked out with the agent's own stage derivation
 * (lib/agent/core/stage.ts, read-only use) from the same facts the agent
 * reads each turn: the deal state, the latest quote, order form and order,
 * and how many messages the agent sent in the lead's latest conversation.
 *
 * The steps are the company's own (flow engine, phase 2): those of the flow the
 * conversation's agent version runs (resolveFlow), that are on, with the
 * company's step names (the playbook's `stages`, resolveSteps). For the default
 * flow with no renamed step they are today's six: Open, Understand, Recommend,
 * Quote, Order form, After (the spec's Close goes out with the quote, so it is
 * part of Quote).
 *
 * `leadStage` reads one lead; `leadStages` reads many with a fixed number of
 * queries (no query per lead), for the Leads list; `stepsInUse` lists the steps
 * of every flow in use, for the list's stage filter. Every read is scoped by
 * account id.
 */
import { and, count, desc, eq, inArray, notInArray, or } from "drizzle-orm";
import type { Db } from "@/db/types";
import {
  agentVersions, conversations, dealStates, messages, orderForms, orders, quoteVersions, quotes,
  type DealFieldValue, type Playbook, type StoredObjection,
} from "@/db/schema";
import { deriveStage, questionBudgetOf, type Stage, type StageFacts, type StageResult } from "@/lib/agent/core/stage";
import { loadStageFacts } from "@/lib/agent/core/stage-facts";
import { objectionTitle, openObjections } from "@/lib/agent/core/objections";
import { priceAsked, recommendationConfirmed } from "@/lib/agent/core/facts";
import { resolveFlow, resolveSteps, STEP_DEFAULTS, type ResolvedStep, type StepKind } from "@/lib/sales-core/flow";
import { t, type MessageKey } from "@/lib/i18n";

/**
 * One step of the stepper. `title`: the company's name for the step (a renamed built-in step, or a later step's own
 * title); null: the platform's name for it (lead.stage.step.<key>, "Quote" for Quote and close).
 */
export type LeadStep = { id: string; kind: StepKind; number: number; title: string | null };

/** What a playbook gives the steps: its stored flow and its stage texts, read defensively. */
export type StepsSource = { flow?: unknown; stages?: unknown };

/**
 * The `?stage=` value of a step (also its data-stage mark and its lead.stage.* key): the step id, except Quote and
 * close, which keeps the stepper's old key "quote" so bookmarked URLs stay valid.
 */
export const stepParam = (id: string): string => (id === "quote_close" ? "quote" : id);
/** The step id a `?stage=` value names: "quote" (and "quote_close") is Quote and close. */
export const stepOfParam = (param: string): string => (param === "quote" ? "quote_close" : param);

/** The platform's name of each built-in step, by its stepper key (stepParam). */
const STEP_LABEL: Record<string, MessageKey> = {
  open: "lead.stage.step.open", understand: "lead.stage.step.understand", recommend: "lead.stage.step.recommend",
  quote: "lead.stage.step.quote", order_form: "lead.stage.step.order_form", after: "lead.stage.step.after",
};

/** A step's name as the seller reads it: the company's, else the platform's ("Quote" for Quote and close), else its id. */
export function stepTitle(s: Pick<LeadStep, "id" | "title">): string {
  if (s.title) return s.title;
  const key = Object.hasOwn(STEP_LABEL, stepParam(s.id)) ? STEP_LABEL[stepParam(s.id)] : undefined;
  return key ? t(key) : s.id;
}

/** The Leads list's stage filter options: each step's `?stage=` value and name. */
export function stageFilterOptions(steps: readonly LeadStep[]): { value: string; label: string }[] {
  return steps.map((s) => ({ value: stepParam(s.id), label: stepTitle(s) }));
}

const builtIn = (s: { id: string; kind: StepKind }) => Object.hasOwn(STEP_DEFAULTS, s.kind) && s.id === s.kind;
const leadStep = (s: ResolvedStep): LeadStep => ({
  id: s.id, kind: s.kind, number: s.number, title: !builtIn(s) ? s.title : s.overridden.title ? s.title : null,
});

/** The steps a playbook's conversations go through: its flow's steps that are on, in order, with the company's names. */
export function leadSteps(playbook: StepsSource): LeadStep[] {
  return resolveSteps(resolveFlow(playbook.flow), playbook.stages).map(leadStep);
}

export type LeadStageView = {
  /** The step the stepper shows: the agent's step, except After before the payment, which shows as Order form. */
  step: LeadStep;
  /** The conversation's steps that are on, in order (the stepper). */
  steps: LeadStep[];
  /** The kind of the agent's own step (StageResult.step.kind). */
  agentKind: StepKind;
  /** The agent's own step as the engine reports it (StageResult.step: id, kind, number, label, variant). */
  agentStep: StageResult["step"];
  /** Deprecated (StageResult.stage): one of the six stage ids. Read `step` / `agentKind`. */
  stage: Stage;
  /** An open objection pauses the stage; its text. */
  objection: string | null;
  /** A person took over the chat: the stage is frozen until the agent is handed back. */
  human: boolean;
  /** The conversation was closed (opt-out or ended). */
  closed: boolean;
  paid: boolean;
  signed: boolean;
  /** The quote waits for the seller's approval. */
  awaitingApproval: boolean;
  /** The buyer asked the price or the form before confirming a recommendation: Recommend (when on) was skipped. */
  skippedRecommend: boolean;
  /** The order form went out for an older quote: the need changed after the quote. */
  backAfterChange: boolean;
  /** The seller's questions before recommending (B2). */
  questionBudget: number;
  /** Before-quote fields still unknown. */
  missing: string[];
};

export type StageInputs = {
  facts: StageFacts;
  playbook: Pick<Playbook, "fields" | "outcomes" | "questionBudget"> & StepsSource;
  deal: { fields: Record<string, DealFieldValue>; objections: readonly StoredObjection[] } | null;
  agentMessages: number;
  conversationStatus: string;
};

/** The view for one lead from its facts (pure). */
export function stageView(i: StageInputs): LeadStageView {
  // The step as the chat counts it (a step's own questions when a company moved one; lib/agent/step-content.ts).
  const r = deriveStage({ ...i.facts, playbook: i.playbook, fields: i.deal?.fields, objections: i.deal?.objections, agentMessages: i.agentMessages, stepQuestions: true });
  const steps = leadSteps(i.playbook);
  const agentStep = steps.find((s) => s.id === r.step.id) ?? steps[0]!;
  // The agent stops selling once the form is out ("after"), but for the seller the deal stays on Order form until it
  // is paid (form with the buyer, or signed and unpaid), when the flow has both steps.
  const formStep = steps.find((s) => s.kind === "order_form" && builtIn(s));
  const step = r.step.kind === "after" && !i.facts.paid && formStep ? formStep : agentStep;
  const recommend = steps.find((s) => s.kind === "recommend" && builtIn(s));
  const past = !!recommend && step.number > recommend.number;
  const open = openObjections(i.deal?.objections);
  return {
    step, steps, agentKind: r.step.kind, agentStep: r.step, stage: r.stage,
    // The buyer's own words (O1); a play with no words recorded shows the play's title.
    objection: r.paused ? open.map((o) => o.words || objectionTitle(o)).join("; ") : null,
    human: i.conversationStatus === "human",
    closed: i.conversationStatus === "closed",
    paid: i.facts.paid,
    signed: i.facts.signed,
    awaitingApproval: i.facts.quote === "awaiting_approval",
    skippedRecommend: past && !recommendationConfirmed(i.deal?.fields) && priceAsked(i.deal?.fields),
    backAfterChange: i.facts.orderForm === "outdated",
    missing: r.missingForQuote,
    questionBudget: questionBudgetOf(i.playbook),
  };
}

const NO_PLAYBOOK: StageInputs["playbook"] = { fields: [], outcomes: { orderForm: true, bankTransfer: true, meeting: true } };

/** One lead's stage, or null when it has no conversation yet. */
export async function leadStage(db: Db, accountId: string, leadId: string): Promise<LeadStageView | null> {
  const [conv] = await db.select({ id: conversations.id, status: conversations.status, versionId: conversations.agentVersionId }).from(conversations)
    .where(and(eq(conversations.accountId, accountId), eq(conversations.leadId, leadId)))
    .orderBy(desc(conversations.createdAt)).limit(1);
  if (!conv) return null;
  const [facts, [version], [deal], [sent]] = await Promise.all([
    loadStageFacts(db, accountId, leadId),
    db.select({ playbook: agentVersions.playbook }).from(agentVersions).where(and(eq(agentVersions.id, conv.versionId), eq(agentVersions.accountId, accountId))),
    db.select({ fields: dealStates.fields, objections: dealStates.objections }).from(dealStates).where(and(eq(dealStates.accountId, accountId), eq(dealStates.leadId, leadId))),
    db.select({ n: count() }).from(messages).where(and(eq(messages.accountId, accountId), eq(messages.conversationId, conv.id), eq(messages.actor, "agent"))),
  ]);
  return stageView({ facts, playbook: version?.playbook ?? NO_PLAYBOOK, deal: deal ?? null, agentMessages: Number(sent?.n ?? 0), conversationStatus: conv.status });
}

/**
 * Stages for many leads of one account, with seven queries whatever the
 * number of leads. Leads without a conversation are left out. The stage facts
 * follow loadStageFacts (lib/agent/core/stage-facts.ts) exactly.
 */
export async function leadStages(db: Db, accountId: string, leadIds: string[]): Promise<Map<string, LeadStageView>> {
  const out = new Map<string, LeadStageView>();
  const ids = [...new Set(leadIds)];
  if (ids.length === 0) return out;
  const [convs, qs, forms, ords, deals] = await Promise.all([
    db.selectDistinctOn([conversations.leadId], { leadId: conversations.leadId, id: conversations.id, status: conversations.status, versionId: conversations.agentVersionId })
      .from(conversations).where(and(eq(conversations.accountId, accountId), inArray(conversations.leadId, ids)))
      .orderBy(conversations.leadId, desc(conversations.createdAt)),
    db.selectDistinctOn([quotes.leadId], { leadId: quotes.leadId, id: quotes.id, status: quotes.status, currentVersion: quotes.currentVersion })
      .from(quotes).where(and(eq(quotes.accountId, accountId), inArray(quotes.leadId, ids), notInArray(quotes.status, ["cancelled", "replaced"])))
      .orderBy(quotes.leadId, desc(quotes.createdAt)),
    db.selectDistinctOn([orderForms.leadId], { leadId: orderForms.leadId, quoteId: orderForms.quoteId, status: orderForms.status, supersededById: orderForms.supersededById, version: quoteVersions.version })
      .from(orderForms).innerJoin(quoteVersions, eq(quoteVersions.id, orderForms.quoteVersionId))
      .where(and(eq(orderForms.accountId, accountId), inArray(orderForms.leadId, ids)))
      .orderBy(orderForms.leadId, desc(orderForms.createdAt)),
    db.selectDistinctOn([orders.leadId], { leadId: orders.leadId, paymentStatus: orders.paymentStatus })
      .from(orders).where(and(eq(orders.accountId, accountId), inArray(orders.leadId, ids)))
      .orderBy(orders.leadId, desc(orders.createdAt)),
    db.select({ leadId: dealStates.leadId, fields: dealStates.fields, objections: dealStates.objections }).from(dealStates)
      .where(and(eq(dealStates.accountId, accountId), inArray(dealStates.leadId, ids))),
  ]);
  if (convs.length === 0) return out;
  const versionIds = [...new Set(convs.map((c) => c.versionId))];
  const [versions, counts] = await Promise.all([
    db.select({ id: agentVersions.id, playbook: agentVersions.playbook }).from(agentVersions)
      .where(and(eq(agentVersions.accountId, accountId), inArray(agentVersions.id, versionIds))),
    db.select({ conversationId: messages.conversationId, n: count() }).from(messages)
      .where(and(eq(messages.accountId, accountId), inArray(messages.conversationId, convs.map((c) => c.id)), eq(messages.actor, "agent")))
      .groupBy(messages.conversationId),
  ]);
  const by = <T extends { leadId: string | null }>(rows: T[]) => new Map(rows.filter((r) => r.leadId).map((r) => [r.leadId!, r]));
  const quoteBy = by(qs);
  const formBy = by(forms);
  const orderBy = by(ords);
  const dealBy = by(deals);
  const playbookOf = new Map(versions.map((v) => [v.id, v.playbook]));
  const sentBy = new Map(counts.map((c) => [c.conversationId, Number(c.n)]));
  for (const c of convs) {
    const quote = quoteBy.get(c.leadId);
    const form = formBy.get(c.leadId);
    const order = orderBy.get(c.leadId);
    const live = form && form.status !== "link_expired" && !form.supersededById;
    const facts: StageFacts = {
      quote: !quote ? "none" : quote.status === "awaiting_approval" ? "awaiting_approval" : "ready",
      orderForm: !live ? "none" : quote && form.quoteId === quote.id && form.version === quote.currentVersion ? "sent" : "outdated",
      signed: !!order,
      paid: order?.paymentStatus === "paid",
    };
    const deal = dealBy.get(c.leadId);
    out.set(c.leadId, stageView({
      facts, playbook: playbookOf.get(c.versionId) ?? NO_PLAYBOOK, deal: deal ? { fields: deal.fields, objections: deal.objections } : null,
      agentMessages: sentBy.get(c.id) ?? 0, conversationStatus: c.status,
    }));
  }
  return out;
}

/**
 * The steps of every flow in use in the account, for the Leads list's stage filter: the live version's, then those of
 * each version an open conversation (open or with a person) runs on, merged by step id in the order of the live flow;
 * a step the live flow does not have goes after the step before it in its own flow. Names: the first version that has
 * the step (the live one first). No version at all: the default steps. One query.
 */
export async function stepsInUse(db: Db, accountId: string): Promise<LeadStep[]> {
  const running = db.selectDistinct({ id: conversations.agentVersionId }).from(conversations)
    .where(and(eq(conversations.accountId, accountId), inArray(conversations.status, ["open", "human"])));
  const rows = await db.select({ status: agentVersions.status, version: agentVersions.version, playbook: agentVersions.playbook }).from(agentVersions)
    .where(and(eq(agentVersions.accountId, accountId), or(eq(agentVersions.status, "live"), inArray(agentVersions.id, running))));
  const ordered = [...rows].sort((a, b) => Number(b.status === "live") - Number(a.status === "live") || b.version - a.version);
  const lists = ordered.length ? ordered.map((v) => leadSteps(v.playbook as StepsSource)) : [leadSteps({})];
  const out: LeadStep[] = [];
  for (const list of lists) {
    list.forEach((s, i) => {
      if (out.some((o) => o.id === s.id)) return;
      const after = i > 0 ? out.findIndex((o) => o.id === list[i - 1]!.id) : -1;
      out.splice(after + 1, 0, s);
    });
  }
  return out.map((s, i) => ({ ...s, number: i + 1 }));
}
