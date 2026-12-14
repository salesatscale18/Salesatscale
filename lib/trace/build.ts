/**
 * The turn record (lib/trace/types.ts) from what a turn already had (PURE: no db, no clock, no env unless passed).
 * Called after the reply is stored (lib/agent/turn.ts) and at the opener send sites; nothing here is ever sent to
 * the model. Source ids and locators of knowledge facts come from the turn's memo (ToolContext.memo.factHits), never
 * from the tool result the model read.
 */
import { PLAY_KEYS, type Playbook, type PlayKey, type StoredObjection } from "@/db/schema";
import { maskCardNumbers } from "@/lib/agent/safety";
import { deriveStage, type StageInput, type StageResult } from "@/lib/agent/core/stage";
import { openObjections } from "@/lib/agent/core/objections";
import { priceAsked } from "@/lib/agent/core/facts";
import { questionSteps, stepHomesDiffer, stepOpenQuestions } from "@/lib/agent/step-content";
import { resolveFlow } from "@/lib/sales-core/flow";
import { effectivePlay, factsText, playFacts } from "@/lib/agent/core/plays";
import { readOpener, textIn, type OpenerSource } from "@/lib/agent/core/opener";
import { salePlayLines } from "@/lib/agent/v2/sale-cards";
import { t, type Locale } from "@/lib/i18n";
import { sha256, stable, toolsHash } from "./hash";
import { TURN_RECORD_V, type OpeningSource, type TurnCard, type TurnGuard, type TurnHeavy, type TurnKnowledge, type TurnRecord, type TurnRecordKind, type TurnStep } from "./types";

/** A full text the record refers to by hash (trace_texts). */
export type TraceTextInput = { hash: string; kind: "instructions" | "playbook"; body: string };

/** A lookup_knowledge hit as the turn's memo keeps it (lib/agent/tools.ts): never in the tool result. */
export type FactHit = { id: string; sourceId: string | null; locator: string | null; label: string | null };

/** The governing version, as the turn read it. */
export type TraceVersion = {
  id: string; number: number; status: string; playbook: Playbook; model: string; effort?: string | null;
  /** Calls only (WP5): part of the playbook hash there. */
  voiceSettings?: unknown;
};

/** One tool call of the turn, in order, as stored; `view`: the text the model read for it (null: none). */
export type TraceCall = {
  name: string; input: unknown; outcome: "ok" | "refused" | "failed"; rule?: string | null;
  result: Record<string, unknown>; view?: string | null;
};

export type TurnFlags = {
  modelRefusal?: boolean;
  emptyRetried?: boolean;
  /** Model calls retried after a tool round (lib/agent/turn.ts callModel). */
  modelRetries?: number;
  maxRounds?: boolean;
  /** A fixed line replaced or stood in for the model's reply: "opt_out" | "card_number" | "handoff". */
  fixedReply?: string;
  linkAppended?: boolean;
};

export type TurnInputs = {
  kind: TurnRecordKind;
  channel: "chat" | "call";
  version: TraceVersion;
  promptCode: string;
  build: string;
  /** The two system blocks as sent; null when no model was called. */
  system?: readonly [string, string] | null;
  /** A call's instructions (no per-turn block): the stable text when `system` is not given. No `heavy` then. */
  instructions?: string | null;
  /** The tool list as sent; null when no model was called. */
  tools?: readonly unknown[] | null;
  /** The turn-start stage inputs (the same as the turn's stage block); null: no step (a fixed reply, an opener). */
  stage?: StageInput | null;
  /** The step as the caller already has it (a call's engine); wins over `stage`. */
  step?: TurnStep | null;
  /** The deal's objections at turn start. */
  objectionsAtStart?: readonly StoredObjection[] | null;
  calls?: readonly TraceCall[];
  factHits?: readonly FactHit[];
  flags?: TurnFlags;
  usage?: { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens?: number } | null;
  rounds?: number;
  ms?: TurnRecord["ms"];
  opening?: TurnRecord["parts"]["opening"];
  error?: string;
};

export type BuiltTurn = { record: TurnRecord; heavy: TurnHeavy | null; texts: TraceTextInput[] };

/** The deploy's build id: VERCEL_GIT_COMMIT_SHA's first 7 characters, else "dev". */
export function buildId(env: Record<string, string | undefined> = process.env): string {
  return env.VERCEL_GIT_COMMIT_SHA?.trim().slice(0, 7) || "dev";
}

/** The stable JSON of what a version governs (playbook, model, effort; on calls the voice settings too) and its hash. */
export function playbookText(v: Pick<TraceVersion, "playbook" | "model" | "effort" | "voiceSettings">, opts: { call?: boolean } = {}): { hash: string; body: string } {
  const body = stable({ playbook: v.playbook, model: v.model, effort: v.effort ?? null, ...(opts.call ? { voiceSettings: v.voiceSettings ?? null } : {}) });
  return { hash: sha256(body), body };
}

/** The step at turn start, from the pure stage (lib/agent/core/stage.ts). */
export function stepOf(stage: StageInput | null | undefined): TurnStep | null {
  if (!stage) return null;
  const step = stepFromResult(deriveStage(stage));
  // A chat turn in a step whose questions were moved (WP4): the step's own open questions, as its stage line listed them.
  if (stage.stepQuestions && !priceAsked(stage.fields)) {
    const flow = resolveFlow(stage.playbook.flow);
    if (questionSteps(flow).some((q) => q.id === step.id) && stepHomesDiffer(stage.playbook.fields, flow, step.id)) {
      return { ...step, questions: stepOpenQuestions(stage.playbook.fields, flow, step.id, stage.fields) };
    }
  }
  return step;
}

/** A stage result (lib/agent/core/stage.ts deriveStage) as the record's step. */
export function stepFromResult(s: Pick<StageResult, "step" | "paused" | "pricesAllowed" | "missingForQuote">): TurnStep {
  return {
    id: s.step.id, kind: s.step.kind, number: s.step.number, label: s.step.label, ...(s.step.variant ? { variant: s.step.variant } : {}),
    paused: s.paused, pricesAllowed: s.pricesAllowed, missingForQuote: [...s.missingForQuote],
  };
}

const parsed = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const ints = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);
const isPlay = (k: unknown): k is PlayKey => typeof k === "string" && (PLAY_KEYS as readonly string[]).includes(k);

/** The guards of a turn: tool refusals and failures with their rule, the figure check, and the turn's own flags. */
export function guardsOf(calls: readonly TraceCall[], flags: TurnFlags = {}): TurnGuard[] {
  const out: TurnGuard[] = [];
  for (const c of calls) {
    if (c.name === "reply_figures") {
      const figures = Array.isArray(c.result.figures) ? (c.result.figures as unknown[]).map(String).join(", ") : undefined;
      const kind = c.result.rewritten ? "figures_rewrite" : c.result.handedOff ? "figures_handoff" : c.result.removed ? "figures_removed" : null;
      if (kind) out.push({ kind, ...(c.rule ? { rule: c.rule } : {}), ...(figures ? { detail: figures } : {}) });
      continue;
    }
    if (c.outcome === "refused") out.push({ kind: "tool_refused", tool: c.name, ...(c.rule ? { rule: c.rule } : {}) });
    else if (c.outcome === "failed") out.push({ kind: "tool_failed", tool: c.name, ...(c.rule ? { rule: c.rule } : {}) });
  }
  if (flags.modelRefusal) out.push({ kind: "model_refusal" });
  if (flags.emptyRetried) out.push({ kind: "empty_retry" });
  for (let i = 0; i < (flags.modelRetries ?? 0); i++) out.push({ kind: "model_retry" });
  if (flags.maxRounds) out.push({ kind: "max_rounds" });
  if (flags.fixedReply) out.push({ kind: "fixed_reply", code: flags.fixedReply });
  if (flags.linkAppended) out.push({ kind: "link_appended" });
  return out;
}

/** The last objection the agent saved this turn (agent_reported): its input and what the tool recorded. */
export function objectionOf(calls: readonly TraceCall[]): TurnRecord["objection"] {
  let out: TurnRecord["objection"] = null;
  for (const c of calls) {
    if (c.name !== "update_deal_state" || c.outcome !== "ok") continue;
    const rec = obj(c.result.objection_recorded);
    if (!rec || typeof rec.play !== "string") continue;
    const input = obj(obj(c.input)?.objection);
    out = {
      play: rec.play,
      step: Number.isInteger(input?.step) ? (input!.step as number) : null,
      attempt: input?.attempt === true,
      status: typeof rec.status === "string" ? rec.status : typeof input?.status === "string" ? (input.status as string) : "open",
      stepsUsed: ints(rec.steps_used),
      attempts: Number.isInteger(rec.attempts) ? (rec.attempts as number) : 0,
      repeatSave: "objection_already_saved" in c.result,
    };
  }
  return out;
}

/** The knowledge lookups of the turn: the query (card numbers masked) and each fact's id, with source and locator from the memo. */
export function knowledgeOf(calls: readonly TraceCall[], hits: readonly FactHit[] = []): TurnKnowledge[] {
  const byId = new Map(hits.map((h) => [h.id, h] as const));
  return calls.filter((c) => c.name === "lookup_knowledge" && c.outcome === "ok").map((c) => {
    // Masked before the cut: a card number straddling the 500th character is masked whole, never half kept.
    const query = maskCardNumbers(String(obj(c.input)?.query ?? "")).text.slice(0, 500);
    const facts = Array.isArray(c.result.facts) ? (c.result.facts as unknown[]).map(obj).filter((f): f is Record<string, unknown> => !!f && typeof f.id === "string") : [];
    return {
      query,
      facts: facts.map((f) => {
        const h = byId.get(f.id as string);
        return { id: f.id as string, sourceId: h?.sourceId ?? null, locator: h?.locator ?? null, label: h?.label ?? (typeof f.source === "string" ? f.source : null) };
      }),
    };
  });
}

/**
 * The cards the model was given this turn: update_deal_state results whose view (what the model read) carries an
 * objection card, or the seller's "Price asked early" card (price_card, V2 chat: its moves as the steps offered).
 */
export function cardsOf(calls: readonly TraceCall[], playbook: Playbook): TurnCard[] {
  const out: TurnCard[] = [];
  for (const c of calls) {
    if (c.name !== "update_deal_state" || c.outcome !== "ok" || !c.view) continue;
    const view = obj(parsed(c.view));
    const price = obj(view?.price_card);
    if (price) {
      out.push({
        play: "price_early", own: effectivePlay(playbook, "price_early").own,
        stepsOffered: Array.isArray(price.do) ? price.do.map((_, n) => n + 1) : [], stepsTaken: [],
        approvedAnswers: 0, playFacts: playFacts(playbook.plays?.price_early).length,
      });
    }
    const card = obj(view?.objection_card);
    const play = obj(c.result.objection_recorded)?.play;
    if (!card || !isPlay(play)) continue;
    const steps = (v: unknown) => (Array.isArray(v) ? v.map((s) => Number(obj(s)?.step)).filter(Number.isInteger) : []);
    out.push({
      play, own: effectivePlay(playbook, play).own,
      stepsOffered: steps(card.steps), stepsTaken: steps(card.taken),
      approvedAnswers: Array.isArray(card.approved_answers) ? card.approved_answers.length : 0,
      playFacts: playFacts(playbook.plays?.[play]).length,
    });
  }
  return out;
}

/** The sale plays a V2 chat's stage block may print the seller's lines of (lib/agent/v2/stage.ts). */
const STAGE_CARD_PLAYS: readonly PlayKey[] = ["need", "fit"];

/**
 * The sale cards the model was given this turn in a "Stage now" block (V2 chat, owner 12 Dec 2026, cards on demand D):
 * the seller's lines for "Finding the real need" / "Fitting the solution" (lib/agent/v2/sale-cards.ts salePlayLines),
 * found in the per-turn context (`context`, system[1]) or in an update_deal_state view's `stage`. One entry per play.
 */
export function stageCardsOf(context: string | null, calls: readonly TraceCall[], playbook: Playbook): TurnCard[] {
  const stages = calls.filter((c) => c.name === "update_deal_state" && c.outcome === "ok" && c.view)
    .map((c) => obj(parsed(c.view!))?.stage).filter((x): x is string => typeof x === "string");
  const out: TurnCard[] = [];
  for (const play of STAGE_CARD_PLAYS) {
    const text = salePlayLines(playbook, play);
    if (!text || !(context?.includes(text) || stages.some((x) => x.includes(text)))) continue;
    const { card, own } = effectivePlay(playbook, play);
    out.push({
      play, own, stepsOffered: own ? card.do.map((_, n) => n + 1) : [], stepsTaken: [],
      approvedAnswers: 0, playFacts: playFacts(playbook.plays?.[play]).length,
    });
  }
  return out;
}

/** A seller text as a stable prompt writes it inside a line (a line break continues indented). */
const asLine = (s: string) => s.replace(/\r\n|\r|\n|\u2028|\u2029/g, "\n  ");

/** Approved answers and play facts that are in the stable prompt the model read (counted by their text in it). */
export function stableCounts(playbook: Playbook, stableText: string): { approvedAnswersInStable: number; playFactsInStable: number } {
  const approvedAnswersInStable = (playbook.objections ?? []).filter((o) => stableText.includes(`"${o.objection}" -> ${o.answer}`)).length;
  let playFactsInStable = 0;
  for (const k of PLAY_KEYS) {
    const facts = playFacts(playbook.plays?.[k]);
    if (!facts.length) continue;
    const text = factsText(facts);
    if (stableText.includes(text) || stableText.includes(asLine(text))) playFactsInStable += facts.length;
  }
  return { approvedAnswersInStable, playFactsInStable };
}

/**
 * Where an opener's question came from (lib/agent/core/opener.ts openerSource), and the question used: the seller's
 * question written in this language, else the general question; the WhatsApp template (no playbook question); a
 * continuation line (no question).
 */
export function openingOf(source: OpenerSource, opener: Playbook["opener"] | null | undefined, language: Locale): NonNullable<TurnRecord["parts"]["opening"]> {
  if (source === "continuation") return { source: "continuing", language };
  if (source === "whatsapp_template") return { source: "whatsapp_template", language };
  const q = textIn(readOpener(opener).question, language);
  return q
    ? { source: "playbook_question", expected: q, language }
    : { source: "general_question", expected: t("buyer.opener.question", undefined, language), language };
}

/**
 * A copy of `v` with card numbers masked in every string (object keys and other values as they are), as `heavy.context`.
 * For what the trace keeps only: the stored tool result and what the model read are never changed.
 */
export function maskedValue(v: unknown): unknown {
  if (typeof v === "string") return maskCardNumbers(v).text;
  if (Array.isArray(v)) return v.map(maskedValue);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, maskedValue(x)]));
  return v;
}

/** The record, what the model read (`heavy`, card numbers masked in the context) and the full texts of one agent message. */
export function buildTurnRecord(i: TurnInputs): BuiltTurn {
  const calls = i.calls ?? [];
  const pb = playbookText(i.version, { call: i.channel === "call" && i.version.voiceSettings !== undefined });
  const system = i.system ?? null;
  const stableText = system ? system[0] : (i.instructions ?? null);
  const stableHash = stableText !== null ? sha256(stableText) : "";
  const open = openObjections(i.objectionsAtStart ?? null)[0] ?? null;
  const counts = stableText !== null ? stableCounts(i.version.playbook, stableText) : { approvedAnswersInStable: 0, playFactsInStable: 0 };
  const record: TurnRecord = {
    v: TURN_RECORD_V,
    kind: i.kind,
    channel: i.channel,
    governed: {
      agentVersionId: i.version.id, versionNumber: i.version.number, versionStatus: i.version.status,
      playbookHash: pb.hash, promptCode: i.promptCode, build: i.build,
      stableHash, contextHash: system ? sha256(system[1]) : null, toolsHash: i.tools ? toolsHash(i.tools) : "",
    },
    step: i.step !== undefined ? i.step : stepOf(i.stage),
    parts: {
      opening: i.opening ?? null,
      openObjection: open ? { play: open.play, stepsTaken: [...open.steps], attempts: open.attempts } : null,
      // The stage-block sale cards are a V2 chat's only: a call's record lists its cards as before (owner, 13 Dec 2026).
      cards: [...(i.channel === "chat" ? stageCardsOf(system ? system[1] : null, calls, i.version.playbook) : []), ...cardsOf(calls, i.version.playbook)],
      ...counts,
    },
    objection: objectionOf(calls),
    knowledge: knowledgeOf(calls, i.factHits),
    guards: guardsOf(calls, i.flags),
    model: {
      id: i.usage?.model ?? i.version.model, ...(i.version.effort ? { effort: i.version.effort } : {}), rounds: i.rounds ?? 0,
      tokens: i.usage ? { in: i.usage.inputTokens, out: i.usage.outputTokens, cacheRead: i.usage.cacheReadTokens, cacheWrite: i.usage.cacheWriteTokens ?? 0 } : null,
    },
    ms: i.ms ?? null,
    ...(i.error ? { error: i.error } : {}),
  };
  const heavy: TurnHeavy | null = system
    ? { context: maskCardNumbers(system[1]).text, results: calls.map((c, n) => ({ sequence: n + 1, name: c.name, view: c.view == null ? null : maskedValue(parsed(c.view)) })) }
    : null;
  const texts: TraceTextInput[] = [
    { hash: pb.hash, kind: "playbook", body: pb.body },
    ...(stableText !== null ? [{ hash: stableHash, kind: "instructions" as const, body: stableText }] : []),
  ];
  return { record, heavy, texts };
}
