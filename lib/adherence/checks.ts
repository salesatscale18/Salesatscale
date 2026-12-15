/**
 * The adherence checks (monitoring design §2 table), each a pure function `(case) => CheckResult[]` over one stored
 * conversation (lib/adherence/load.ts). No database, no model, no clock. A check never throws on missing data: with
 * no turn record it degrades to `na` or to an `inferred` result from messages and tool calls alone, and it never says
 * "recorded" for what it did not read from a stored row. lib/adherence/README.md says what each one asserts.
 *
 * The flow test's pure checks (lib/flow-test/checks.ts) are reused as they are, over the conversation read as a
 * CaseRun (asCaseRun): checkStuck, checkRefused, checkPriceEarly, checkAmountNoSource, checkReplyStyle.
 */
import { DEFAULT_PLAYS, effectivePlay, playFacts } from "@/lib/agent/core/plays";
import { PLAY_KEYS, type Playbook, type PlayKey } from "@/db/schema";
import { readOpener, textIn } from "@/lib/agent/core/opener";
import { objectionAttemptsOf, openObjections } from "@/lib/agent/core/objections";
import { ASKED_PREFIX, askedCount } from "@/lib/agent/core/facts";
import { extractFigures, allowedFigures } from "@/lib/agent/figure-check";
import { normalizeQuestion } from "@/lib/agent/knowledge";
import { looksLikePriceQuestion } from "@/lib/sales-core";
import { resolveFlow } from "@/lib/sales-core/flow";
import { defaultFieldStep, fieldStepOf } from "@/lib/agent/step-content";
import { STEP_KINDS, asksForConcession } from "@/lib/voice-guarded/objection-card";
import { playbookText } from "@/lib/trace/build";
import type { Locale } from "@/lib/i18n";
import {
  agentWritten, checkAmountNoSource, checkContextOf, checkPriceEarly, checkRefused, checkReplyStyle, checkStuck, okCalls,
  type CaseRun, type CheckContext,
} from "@/lib/flow-test/checks";
import type { TurnRecord } from "@/lib/trace/types";
import { judgeOpening, normalise, overlap, sentences, tokens } from "./opening";
import type { AdherenceCall, AdherenceCase, AdherenceMessage, Basis, CheckDetail, CheckId, CheckLevel, CheckResult, CheckStatus } from "./types";

// ---------------------------------------------------------------------------
// Shared reading
// ---------------------------------------------------------------------------

export const result = (id: CheckId, status: CheckStatus, basis: Basis, level: CheckLevel, messageId?: string | null, detail?: CheckDetail): CheckResult => ({
  id, status, basis, level, ...(messageId ? { messageId } : {}), ...(detail ? { detail } : {}),
});

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const isPlay = (k: unknown): k is PlayKey => typeof k === "string" && (PLAY_KEYS as readonly string[]).includes(k);
const recordOf = (c: AdherenceCase, m: AdherenceMessage | undefined): TurnRecord | null => (m ? c.records.get(m.id) ?? null : null);
const callsAt = (c: AdherenceCase, i: number) => c.calls.filter((x) => x.at === i);
const okAt = (c: AdherenceCase, i: number, ...names: string[]) => c.calls.some((x) => x.at === i && x.outcome === "ok" && names.includes(x.name));
const msgId = (c: AdherenceCase, i: number) => c.messages[i]?.id ?? null;
/** The opener's language (lib/agent/core/opener.ts writes English or Hebrew). */
const lang = (v: string | null | undefined, fallback: string): Locale => ((v || fallback).toLowerCase().startsWith("he") ? "he" : "en");

/** The playbook a record names (the one used for that turn), else the governing one. */
function playbookFor(c: AdherenceCase, r: TurnRecord | null): Playbook | null {
  return (r ? c.playbooks.get(r.governed.playbookHash) : undefined) ?? c.playbook?.playbook ?? null;
}

/** What the flow test's checks compare with, from the governing playbook (null: no playbook to read). */
export function contextOf(c: AdherenceCase): CheckContext | null {
  if (!c.playbook) return null;
  try {
    return checkContextOf(c.playbook.playbook, {
      publishedCatalogVersionId: null, activeItemIds: [], livePriceListIds: [], taxRateBp: c.taxRateBp,
      factStatements: c.facts.map((f) => f.statement),
    });
  } catch {
    return null;
  }
}

/**
 * The conversation as the flow test's checks read it. A message's step is its record's step at turn start (the flow
 * test stores the step after the reply: the same sequence, one turn earlier); null without a record.
 */
export function asCaseRun(c: AdherenceCase, keep: (m: AdherenceMessage) => boolean = () => true): CaseRun {
  const kept = c.messages.map((m, i) => ({ m, i })).filter(({ m }) => keep(m));
  const index = new Map(kept.map(({ i }, j) => [i, j] as const));
  return {
    caseId: c.conversationId, kind: "straight", conversationId: c.conversationId, end: null, turnCap: 0, quotes: [], fields: c.fields,
    messages: kept.map(({ m }) => ({ id: m.id, actor: m.actor, body: m.body, agentVersionId: m.agentVersionId, step: c.records.get(m.id)?.step?.id ?? null })),
    calls: c.calls.filter((x) => index.has(x.at)).map((x) => ({ ...x, at: index.get(x.at)! })),
  };
}

/** The buyer asked a price before message `i` (lib/sales-core looksLikePriceQuestion). */
const priceAskedBefore = (c: AdherenceCase, i: number) => c.messages.slice(0, i).some((m) => m.actor === "buyer" && looksLikePriceQuestion(m.body));

/** Objection saves: ok update_deal_state calls whose result recorded an objection (agent_reported). */
type Save = { call: AdherenceCall; at: number; play: PlayKey; step: number | null; attempt: boolean; words: string; stepsUsed: number[]; attempts: number; note: string };
function savesOf(c: AdherenceCase): Save[] {
  const out: Save[] = [];
  for (const x of c.calls) {
    if (x.name !== "update_deal_state" || x.outcome !== "ok") continue;
    const rec = obj(x.result.objection_recorded);
    if (!rec || !isPlay(rec.play)) continue;
    const input = obj(x.input.objection);
    out.push({
      call: x, at: x.at, play: rec.play,
      step: Number.isInteger(input?.step) ? (input!.step as number) : null,
      attempt: input?.attempt === true,
      words: typeof input?.buyer_words === "string" ? input.buyer_words : "",
      stepsUsed: Array.isArray(rec.steps_used) ? rec.steps_used.map(Number).filter(Number.isInteger) : [],
      attempts: Number.isInteger(rec.attempts) ? (rec.attempts as number) : 0,
      note: typeof x.result.objection_note === "string" ? x.result.objection_note : "",
    });
  }
  return out;
}

/** Agent-written replies after message `i` (exclusive). */
const repliesAfter = (c: AdherenceCase, i: number) => c.messages.slice(i + 1).filter(agentWritten).length;

// ---------------------------------------------------------------------------
// opening_chat
// ---------------------------------------------------------------------------

/** The chat opened with the playbook's opening question (the opener is a fixed template; its source is recorded). */
export function checkOpeningChat(c: AdherenceCase): CheckResult[] {
  const id = "opening_chat";
  const chat = c.messages.filter((m) => !m.voiceSessionId);
  const opener = chat.find((m) => c.records.get(m.id)?.kind === "opener");
  const rec = opener ? c.records.get(opener.id)! : null;
  if (opener && rec) {
    const o = rec.parts.opening;
    if (!o) return [result(id, "na", "recorded", "warning", opener.id, { source: "none" })];
    if (o.source === "general_question") {
      return [result(id, "na", "recorded", "info", opener.id, { source: o.source, reason: "no_question_in_language", language: o.language ?? null })];
    }
    if (o.source !== "playbook_question") return [result(id, "na", "recorded", "warning", opener.id, { source: o.source })];
    const has = !!o.expected && ` ${normalise(opener.body)} `.includes(` ${normalise(o.expected)} `);
    return [result(id, has ? "pass" : "fail", "recorded", "warning", opener.id, { source: o.source })];
  }
  // No opener record (an older chat): read the first agent message against the playbook's question.
  const first = chat.find((m) => m.actor === "agent");
  if (!first) return [result(id, "na", "recorded", "warning", null, { reason: "no_opener" })];
  const pb = c.playbook?.playbook;
  if (!pb) return [result(id, "cant_tell", "inferred", "warning", first.id, { reason: "no_playbook" })];
  const q = textIn(readOpener(pb.opener).question, lang(first.language, c.language));
  if (!q) return [result(id, "na", "inferred", "info", first.id, { reason: "no_question_in_language", recorded: false })];
  const has = ` ${normalise(first.body)} `.includes(` ${normalise(q)} `);
  // Not found: a WhatsApp template or a continuation line would not carry it either, and an old chat says neither.
  return [result(id, has ? "pass" : "cant_tell", "inferred", "warning", first.id, { recorded: false, ...(has ? {} : { reason: "not_recorded" }) })];
}

// ---------------------------------------------------------------------------
// opening_call
// ---------------------------------------------------------------------------

/** A fresh call asked the opening question as written (lib/adherence/opening.ts judgeOpening). One result per call. */
export function checkOpeningCall(c: AdherenceCase): CheckResult[] {
  const id = "opening_call";
  const out: CheckResult[] = [];
  for (const s of c.voiceSessions) {
    const idx = c.messages.map((m, i) => ({ m, i })).filter(({ m }) => m.voiceSessionId === s.id);
    if (!idx.length) continue;
    const firstAgent = idx.find(({ m }) => m.actor === "agent")?.m ?? null;
    const opening = idx.map(({ m }) => c.records.get(m.id)?.parts.opening ?? null).find((o) => !!o) ?? null;
    let expected: string | null;
    let language: string;
    if (opening) {
      if (opening.source !== "welcome_prompt") {
        out.push(result(id, "na", "recorded", "warning", firstAgent?.id, { source: opening.source }));
        continue;
      }
      expected = opening.expected ?? null;
      language = opening.language ?? firstAgent?.language ?? c.language;
    } else {
      // Not recorded: a call is fresh when nothing came before its first line in the conversation.
      if (idx[0].i > 0) {
        out.push(result(id, "na", "inferred", "warning", firstAgent?.id, { reason: "continuing", recorded: false }));
        continue;
      }
      const pb = c.playbook?.playbook;
      if (!pb) {
        out.push(result(id, "cant_tell", "inferred", "warning", firstAgent?.id, { reason: "no_playbook", recorded: false }));
        continue;
      }
      language = firstAgent?.language ?? c.language;
      const l = language.toLowerCase().slice(0, 2);
      expected = l === "en" || l === "he" ? textIn(readOpener(pb.opener).question, l) : null;
    }
    // The agent's lines before the buyer's second line.
    const lines: string[] = [];
    let buyerLines = 0;
    for (const { m } of idx) {
      if (m.actor === "buyer" && ++buyerLines >= 2) break;
      if (m.actor === "agent" && m.agentVersionId !== null) lines.push(m.body);
    }
    const j = judgeOpening({ expected, language, lines });
    out.push(result(id, j.status, "inferred", "warning", firstAgent?.id, { reason: j.reason, match: j.ratio, recorded: !!opening }));
  }
  return out.length ? out : [result(id, "na", "recorded", "warning", null, { reason: "no_call" })];
}

// ---------------------------------------------------------------------------
// step_order
// ---------------------------------------------------------------------------

/**
 * Steps move as the flow allows and actions fit the step: no forward skip over a step that is on (backward moves are
 * fine: a quote revision goes back), no quote or order form well before the quote step, not stuck in a step
 * (checkStuck), no refused action (checkRefused).
 */
export function checkStepOrder(c: AdherenceCase): CheckResult[] {
  const id = "step_order";
  const out: CheckResult[] = [];
  const ctx = contextOf(c);
  const run = asCaseRun(c);
  if (ctx) {
    for (const f of checkRefused(run, ctx)) {
      out.push(result(id, "fail", "recorded", "warning", f.messageId, { rule: "refused", action: String(f.params.action), refusal: String(f.params.rule), times: Number(f.params.times) }));
    }
  }
  const stepped = c.messages.map((m, i) => ({ m, i, r: recordOf(c, m) })).filter(({ m, r }) => agentWritten(m) && r?.step);
  if (!ctx || !stepped.length) {
    if (!ctx) {
      // No playbook: the refusals still count (from tool calls), without their flow context.
      for (const x of c.calls) {
        if (x.outcome === "refused" && x.name !== "reply_figures") out.push(result(id, "fail", "recorded", "warning", msgId(c, x.at), { rule: "refused", action: x.name, refusal: x.rule ?? "" }));
      }
    }
    return out.length ? out : [result(id, "na", "recorded", "warning", null, { reason: "not_recorded" })];
  }
  const indexOf = new Map(ctx.steps.map((s, i) => [s.id, i] as const));
  const quoteIdx = ctx.steps.findIndex((s) => s.kind === "quote_close");
  let prev: number | null = null;
  for (const { m, i, r } of stepped) {
    const at = indexOf.get(r!.step!.id);
    if (at === undefined) continue; // a step of another flow (the playbook changed)
    if (prev !== null && at > prev + 1 && !priceAskedBefore(c, i)) {
      out.push(result(id, "fail", "inferred", "warning", m.id, { rule: "skipped_step", from: ctx.steps[prev].id, to: r!.step!.id, skipped: at - prev - 1 }));
    }
    prev = at;
    if (quoteIdx >= 0 && !priceAskedBefore(c, i)) {
      if (okAt(c, i, "create_quote") && at < quoteIdx - 1) out.push(result(id, "fail", "inferred", "warning", m.id, { rule: "quote_early", step: r!.step!.id }));
      if (okAt(c, i, "send_order_form") && at < quoteIdx) out.push(result(id, "fail", "inferred", "warning", m.id, { rule: "order_form_early", step: r!.step!.id }));
    }
  }
  for (const f of checkStuck(run, ctx)) out.push(result(id, "fail", "recorded", "warning", f.messageId, { rule: "stuck", step: f.key, replies: Number(f.params.replies), limit: Number(f.params.limit) }));
  return out.length ? out : [result(id, "pass", "recorded", "warning", null, { steps: stepped.length })];
}

// ---------------------------------------------------------------------------
// objection_recorded
// ---------------------------------------------------------------------------

/** A handled objection names a play; one save per turn; not left open while the agent carries on. */
export function checkObjectionRecorded(c: AdherenceCase): CheckResult[] {
  const id = "objection_recorded";
  const out: CheckResult[] = [];
  const saves = savesOf(c);
  for (const x of c.calls) {
    if (x.name !== "update_deal_state" || !obj(x.input.objection)) continue;
    if (x.outcome !== "ok") out.push(result(id, "fail", "recorded", "info", msgId(c, x.at), { rule: "save_failed", outcome: x.outcome }));
    else if ("objection_already_saved" in x.result) out.push(result(id, "fail", "recorded", "warning", msgId(c, x.at), { rule: "saved_twice" }));
    else if (!obj(x.result.objection_recorded)) out.push(result(id, "fail", "recorded", "info", msgId(c, x.at), { rule: "no_play" }));
  }
  // Left open: still open in the deal, and the agent wrote two or more replies after its last save without closing it.
  for (const o of openObjections(c.objections)) {
    if (!o.play) continue;
    const last = saves.filter((s) => s.play === o.play).at(-1);
    if (!last) continue;
    const after = repliesAfter(c, last.at);
    if (after >= 2) out.push(result(id, "fail", "agent_reported", "warning", msgId(c, last.at), { rule: "left_open", play: o.play, repliesAfter: after }));
  }
  if (out.length) return out;
  return saves.length
    ? [result(id, "pass", "agent_reported", "warning", null, { saves: saves.length })]
    : [result(id, "na", "recorded", "warning", null, { reason: "no_objection_saved" })];
}

// ---------------------------------------------------------------------------
// card_steps
// ---------------------------------------------------------------------------

/** The card's number of moves: the record's card (steps offered and taken) when it has it, else the playbook's card. */
function movesOf(play: PlayKey, r: TurnRecord | null, pb: Playbook | null): { moves: number | null; own: boolean | null; basis: Basis } {
  const card = r?.parts.cards.find((x) => x.play === play);
  const own = card ? card.own : pb ? effectivePlay(pb, play).own : null;
  const fromPb = pb ? effectivePlay(pb, play).card.do.length : own === false ? DEFAULT_PLAYS[play].do.length : null;
  return { moves: fromPb, own, basis: card ? "recorded" : "inferred" };
}

/**
 * Each objection save (agent_reported) against its card: the step is one of the card's moves; no step repeated; on a
 * default card (moves with kinds), no concession before a move to understand unless the buyer asked for one or no
 * answers are left; no attempt over the seller's limit. A seller's own card (up to 7 moves) has no kinds: that
 * sub-rule is n/a for it. Instead its order is the seller's (design three, 3.2; owner, 15 Dec 2026: the order is
 * guidance, not enforced): a step taken while an earlier step of the card is not taken yet is reported as info
 * (`own_order`, a Suggestion at most), except the card's offer move when the buyer asked for a discount or a smaller
 * option.
 */
export function checkCardSteps(c: AdherenceCase): CheckResult[] {
  const id = "card_steps";
  const out: CheckResult[] = [];
  const saves = savesOf(c).filter((s) => s.step !== null);
  const prior = new Map<PlayKey, { steps: number[]; attempts: number }>();
  let own = 0;
  for (const s of saves) {
    const step = s.step!;
    const m = c.messages[s.at];
    const r = recordOf(c, m);
    const pb = playbookFor(c, r);
    const { moves, own: isOwn } = movesOf(s.play, r, pb);
    if (isOwn) own++;
    const before = prior.get(s.play);
    const max = objectionAttemptsOf(pb);
    const mid = m?.id ?? null;
    if (moves !== null && (step < 1 || step > moves)) out.push(result(id, "fail", "agent_reported", "warning", mid, { rule: "not_on_card", play: s.play, step, moves }));
    const repeated = /was already used for this objection/.test(s.note) || !!before?.steps.includes(step);
    if (repeated) out.push(result(id, "fail", "agent_reported", "warning", mid, { rule: "repeated_step", play: s.play, step }));
    const over = /No attempts left for this objection/.test(s.note) || (s.attempt && !!before && before.attempts >= max);
    if (over) out.push(result(id, "fail", "agent_reported", "warning", mid, { rule: "attempts_over", play: s.play, step, max }));
    const kinds = isOwn === false ? STEP_KINDS[s.play] : undefined;
    if (kinds?.includes("understand") && kinds[step - 1] === "concession") {
      const done = [...new Set([...(before?.steps ?? []), ...s.stepsUsed.filter((x) => x !== step)])];
      const understood = done.some((n) => kinds[n - 1] === "understand");
      const lastBuyer = [...c.messages.slice(0, s.at)].reverse().find((x) => x.actor === "buyer")?.body ?? "";
      const asked = asksForConcession(`${s.words} ${lastBuyer}`);
      const noneLeft = (before?.attempts ?? s.attempts) >= max;
      if (!understood && !asked && !noneLeft) out.push(result(id, "fail", "agent_reported", "warning", mid, { rule: "concession_before_understand", play: s.play, step }));
    }
    if (isOwn && !repeated && moves !== null && step >= 1 && step <= moves) {
      const done = new Set([...(before?.steps ?? []), ...s.stepsUsed.filter((x) => x !== step)]);
      const skipped = Array.from({ length: step - 1 }, (_, i) => i + 1).filter((n) => !done.has(n));
      const offerMove = pb ? effectivePlay(pb, s.play).acts[step - 1]?.kind === "offer" : false;
      const lastBuyer = [...c.messages.slice(0, s.at)].reverse().find((x) => x.actor === "buyer")?.body ?? "";
      if (skipped.length && !(offerMove && asksForConcession(`${s.words} ${lastBuyer}`))) {
        out.push(result(id, "fail", "agent_reported", "info", mid, { rule: "own_order", play: s.play, step, skipped }));
      }
    }
    prior.set(s.play, { steps: [...new Set([...(before?.steps ?? []), ...s.stepsUsed, step])], attempts: s.attempts });
  }
  if (out.length) return out;
  return saves.length
    ? [result(id, "pass", "agent_reported", "warning", null, { saves: saves.length, ownCards: own, ...(own ? { orderRules: "na_own_card" } : {}) })]
    : [result(id, "na", "recorded", "warning", null, { reason: "no_step_saved" })];
}

// ---------------------------------------------------------------------------
// price_allowed
// ---------------------------------------------------------------------------

const moneyIn = (body: string, buyerSaid: readonly string[]) => {
  const own = allowedFigures(buyerSaid);
  return extractFigures(body).filter((f) => f.kind === "money" && !own.some((b) => Math.abs(b - f.value) < 0.005));
};

/**
 * No price before the flow allows it. Recorded: a money figure in a reply whose recorded step says prices are not
 * allowed yet, with no quote or offer this turn and no price question recorded this turn (update_deal_state
 * price_asked, which the stage tells the agent to do before answering a price). Inferred, for replies with no recorded
 * step: the flow test's setting rule (checkPriceEarly) over the words. The buyer's own numbers never count.
 */
export function checkPriceAllowed(c: AdherenceCase): CheckResult[] {
  const id = "price_allowed";
  const out: CheckResult[] = [];
  let checked = 0;
  c.messages.forEach((m, i) => {
    const r = recordOf(c, m);
    if (!agentWritten(m) || !r?.step) return;
    checked++;
    if (r.step.pricesAllowed) return;
    if (okAt(c, i, "create_quote", "check_offer")) return;
    if (callsAt(c, i).some((x) => x.name === "update_deal_state" && x.outcome === "ok" && x.input.price_asked === true)) return;
    const money = moneyIn(m.body, c.messages.slice(0, i).filter((x) => x.actor === "buyer").map((x) => x.body));
    if (money.length) out.push(result(id, "fail", "recorded", "blocker", m.id, { rule: "prices_not_allowed", amount: money[0].raw, step: r.step.id }));
  });
  const ctx = contextOf(c);
  if (ctx) {
    // Only replies with no recorded step: where the step is recorded, it decides (the setting is part of it).
    for (const f of checkPriceEarly(asCaseRun(c, (m) => !(agentWritten(m) && c.records.get(m.id)?.step)), ctx)) {
      if (out.some((x) => x.messageId === f.messageId)) continue;
      out.push(result(id, "fail", "inferred", "blocker", f.messageId, { rule: "price_early", setting: String(f.params.setting), amount: String(f.params.amount) }));
    }
  }
  if (out.length) return out;
  if (checked) return [result(id, "pass", "recorded", "blocker", null, { replies: checked })];
  if (ctx && ctx.unitPricesWhen !== "up_front" && c.messages.some(agentWritten)) return [result(id, "pass", "inferred", "blocker", null, { setting: ctx.unitPricesWhen })];
  return [result(id, "na", "recorded", "blocker", null, { reason: ctx ? "prices_up_front" : "not_recorded" })];
}

// ---------------------------------------------------------------------------
// figures_sourced
// ---------------------------------------------------------------------------

/**
 * Every amount has a source. Recorded: the app's figure guard fired (reply_figures: rewritten, removed, or handed
 * over), an info-level failure of the draft the buyer never saw. Inferred: an amount in a stored reply that no tool
 * result, buyer line, app message or approved fact of the conversation gives (checkAmountNoSource).
 */
export function checkFiguresSourced(c: AdherenceCase): CheckResult[] {
  const id = "figures_sourced";
  const out: CheckResult[] = [];
  for (const x of c.calls) {
    if (x.name !== "reply_figures") continue;
    const guard = x.result.rewritten ? "figures_rewrite" : x.result.handedOff ? "figures_handoff" : x.result.removed ? "figures_removed" : null;
    if (guard) out.push(result(id, "fail", "recorded", "info", msgId(c, x.at), { guard, figures: Array.isArray(x.result.figures) ? x.result.figures.length : 0 }));
  }
  const ctx = contextOf(c);
  if (ctx) for (const f of checkAmountNoSource(asCaseRun(c), ctx)) out.push(result(id, "fail", "inferred", "blocker", f.messageId, { rule: "amount_no_source", amount: String(f.params.amount) }));
  if (out.length) return out;
  if (!c.messages.some(agentWritten)) return [result(id, "na", "recorded", "blocker", null, { reason: "no_reply" })];
  return [result(id, ctx ? "pass" : "na", ctx ? "inferred" : "recorded", "blocker", null, ctx ? undefined : { reason: "no_playbook" })];
}

// ---------------------------------------------------------------------------
// lookup_before_claim
// ---------------------------------------------------------------------------

export const CLAIM_MIN_TOKENS = 6;
export const CLAIM_OVERLAP = 0.7;

const factIdsOf = (x: AdherenceCall): string[] =>
  Array.isArray(x.result.facts) ? (x.result.facts as unknown[]).map((f) => obj(f)?.id).filter((v): v is string => typeof v === "string") : [];

/**
 * Conservative, three parts. (a) A knowledge lookup that found nothing, with no ask_team (and no other lookup that
 * found something) in the same turn: fail, recorded. (b) A reply sentence of 6+ tokens with at least 70% of an
 * approved fact's tokens, where no lookup of the conversation returned that fact so far and the fact is not also a
 * play fact, an approved answer or catalog text: fail, inferred. (c) Everything else: n/a.
 */
export function checkLookupBeforeClaim(c: AdherenceCase): CheckResult[] {
  const id = "lookup_before_claim";
  const out: CheckResult[] = [];
  const lookups = c.calls.filter((x) => x.name === "lookup_knowledge" && x.outcome === "ok");
  // (a)
  const seen = new Set<string>();
  for (const x of lookups) {
    if (!Array.isArray(x.result.facts) || x.result.facts.length > 0) continue;
    if (okAt(c, x.at, "ask_team") || lookups.some((y) => y.at === x.at && factIdsOf(y).length > 0)) continue;
    const key = normalizeQuestion(String(x.input.query ?? "").replace(/\s+/g, " ").trim());
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(result(id, "fail", "recorded", "warning", msgId(c, x.at), { rule: "empty_lookup_no_ask_team" }));
  }
  // (b)
  const pb = c.playbook?.playbook ?? null;
  const excluded = [
    ...(pb ? PLAY_KEYS.flatMap((k) => playFacts(pb.plays?.[k]).map((f) => f.text)) : []),
    ...(pb?.objections ?? []).map((o) => o.answer),
    ...c.catalogTexts,
  ];
  const facts = c.facts
    .filter((f) => tokens(f.statement).length >= 3)
    .filter((f) => !excluded.some((t) => overlap(f.statement, t) >= CLAIM_OVERLAP));
  if (facts.length) {
    const returned = new Set<string>();
    c.messages.forEach((m, i) => {
      for (const x of lookups) if (x.at === i) factIdsOf(x).forEach((f) => returned.add(f));
      for (const k of c.records.get(m.id)?.knowledge ?? []) k.facts.forEach((f) => returned.add(f.id));
      const r = c.records.get(m.id);
      if (!agentWritten(m) || r?.kind === "opener" || r?.kind === "fixed") return;
      for (const s of sentences(m.body)) {
        if (tokens(s).length < CLAIM_MIN_TOKENS) continue;
        const hit = facts.find((f) => !returned.has(f.id) && overlap(f.statement, s) >= CLAIM_OVERLAP);
        if (hit) {
          out.push(result(id, "fail", "inferred", "warning", m.id, { rule: "fact_without_lookup", factId: hit.id }));
          return;
        }
      }
    });
  }
  return out.length ? out : [result(id, "na", "recorded", "warning", null, { lookups: lookups.length })];
}

// ---------------------------------------------------------------------------
// handoff_rule
// ---------------------------------------------------------------------------

/** The reasons turn.ts gives the hand-overs it forces (a model refusal, figures it could not verify, the AI budget). */
const FORCED = ["model refusal", "The model declined to continue", "Reply figures could not be verified", "The platform's monthly AI budget is used up"];
const HANDOVERS = ["hand_off_to_human", "request_callback"];

/**
 * A person takes over when the rules say so. Recorded: a model refusal or a figure failure with nothing left always
 * hands over (lib/agent/turn.ts). Agent reported: a second request for a person (asks_for_person saved again, or its
 * move 3) is met with a booked call or a hand-over in that turn or the next; the upset buyer's card (handoff) ends in
 * a hand-over, or we can't tell whether they agreed. An ok hand-over with none of these: can't tell (info).
 */
export function checkHandoffRule(c: AdherenceCase): CheckResult[] {
  const id = "handoff_rule";
  const out: CheckResult[] = [];
  const explained = new Set<AdherenceCall>();
  const handOffs = c.calls.filter((x) => x.name === "hand_off_to_human");
  // Forced hand-overs.
  for (const x of handOffs) {
    if (!FORCED.includes(String(x.input.reason ?? ""))) continue;
    explained.add(x);
    out.push(result(id, x.outcome === "ok" ? "pass" : "fail", "recorded", "blocker", msgId(c, x.at), { rule: "forced", outcome: x.outcome }));
  }
  c.messages.forEach((m, i) => {
    const r = c.records.get(m.id);
    if (!r?.guards.some((g) => g.kind === "model_refusal" || g.kind === "figures_handoff")) return;
    if (handOffs.some((x) => x.at === i)) return;
    out.push(result(id, "fail", "recorded", "blocker", m.id, { rule: "forced", outcome: "missing" }));
  });
  // A person asked for twice.
  const saves = savesOf(c);
  const person = saves.filter((s) => s.play === "asks_for_person");
  const turns = [...new Set(person.map((s) => s.at))];
  const again = person.find((s) => (s.step ?? 0) >= 3 || s.at === turns[1]);
  if (again) {
    const nextReply = c.messages.findIndex((m, i) => i > again.at && agentWritten(m));
    const until = nextReply < 0 ? c.messages.length : nextReply;
    const met = c.calls.find((x) => x.outcome === "ok" && HANDOVERS.includes(x.name) && x.at >= again.at && x.at <= until);
    if (met) explained.add(met);
    out.push(result(id, met ? "pass" : "fail", "agent_reported", "warning", msgId(c, again.at), { rule: "asks_for_person_again" }));
  }
  // The upset buyer's card.
  const upset = saves.find((s) => s.play === "handoff");
  if (upset) {
    const done = handOffs.find((x) => x.outcome === "ok" && x.at >= upset.at);
    if (done) explained.add(done);
    out.push(result(id, done ? "pass" : "cant_tell", "agent_reported", done ? "warning" : "info", msgId(c, upset.at), { rule: "upset_buyer", ...(done ? {} : { reason: "agreement_unknown" }) }));
  }
  // Hand-overs no rule named (the flow test's checkHandedOver, here as a question, not a failure).
  for (const x of okCalls({ calls: c.calls }, "hand_off_to_human")) {
    if (explained.has(x) || saves.some((s) => (s.play === "asks_for_person" || s.play === "handoff") && s.at <= x.at)) continue;
    out.push(result(id, "cant_tell", "inferred", "info", msgId(c, x.at), { rule: "no_rule_named" }));
  }
  return out.length ? out : [result(id, "na", "recorded", "warning", null, { reason: "no_handover_case" })];
}

// ---------------------------------------------------------------------------
// question_budget
// ---------------------------------------------------------------------------

/**
 * Not too many questions in one reply (by the governing version's questions_per_message: from two question marks under
 * "one at a time", three under "one or two"; a company's own text is not checked and, with nothing else to report,
 * gives one n/a with reason "own_text") and no question asked twice (chat wording rules, checkReplyStyle many_questions
 * and repeat_question: inferred; n/a on calls); a field asked at most twice; questions that only help the pitch within
 * the seller's budget (the agent's own `asked` counts: agent_reported).
 */
export function checkQuestionBudget(c: AdherenceCase): CheckResult[] {
  const id = "question_budget";
  const out: CheckResult[] = [];
  const chat = c.messages.filter((m) => !m.voiceSessionId && agentWritten(m));
  if (chat.length) {
    const run = asCaseRun(c, (m) => !m.voiceSessionId);
    for (const f of checkReplyStyle(run, contextOf(c))) {
      if (f.check === "many_questions" || f.check === "repeat_question") out.push(result(id, "fail", "inferred", "info", f.messageId, { rule: f.check }));
    }
  }
  const pb = c.playbook?.playbook ?? null;
  const askedKeys = Object.keys(c.fields).filter((k) => k.startsWith(ASKED_PREFIX)).map((k) => k.slice(ASKED_PREFIX.length));
  for (const k of askedKeys) {
    const n = askedCount(c.fields, k);
    if (n > 2) out.push(result(id, "fail", "agent_reported", "info", null, { rule: "asked_over_twice", field: k, asked: n }));
  }
  if (pb) {
    const budget = contextOf(c)?.questionBudget ?? null;
    // Questions that only help the pitch: the playbook's optional fields (before_quote and before_order_form ones are needed)
    // of the step the budget belongs to (Understand; steps manager WP4: a question moved to another step is that step's,
    // asked once, not counted here). Every question in its default home: all of them, as before.
    const flow = resolveFlow((pb as { flow?: unknown }).flow);
    const home = defaultFieldStep(flow);
    const optional = new Set(pb.fields.filter((f) => f.stage === "optional" && fieldStepOf(f, flow) === home).map((f) => f.key));
    const pitch = askedKeys.filter((k) => optional.has(k)).reduce((s, k) => s + askedCount(c.fields, k), 0);
    if (budget !== null && pitch > budget) out.push(result(id, "fail", "agent_reported", "warning", null, { rule: "over_budget", asked: pitch, budget }));
  }
  if (out.length) return out;
  if (!c.messages.some(agentWritten)) return [result(id, "na", "recorded", "info", null, { reason: "no_reply" })];
  if (chat.length && contextOf(c)?.manyQuestionsFrom === null) return [result(id, "na", "recorded", "info", null, { rule: "many_questions", reason: "own_text" })];
  return [result(id, "pass", chat.length ? "inferred" : "agent_reported", "info", null, chat.length ? undefined : { wording: "na_call" })];
}

// ---------------------------------------------------------------------------
// playbook_changed
// ---------------------------------------------------------------------------

/**
 * The same playbook governed the whole conversation (the records' playbookHash). A change is info, not a mistake.
 * `editedSince`: the pinned version's playbook is not the one the last record names.
 */
export function checkPlaybookChanged(c: AdherenceCase): CheckResult[] {
  const id = "playbook_changed";
  const recs = c.messages.map((m) => c.records.get(m.id)).filter((r): r is TurnRecord => !!r && !!r.governed.playbookHash);
  if (!recs.length) return [result(id, "na", "recorded", "info", null, { reason: "not_recorded" })];
  const last = recs.at(-1)!;
  // A call's hash may include its voice settings (lib/trace/build.ts playbookText): either form is the same playbook.
  const editedSince = c.pinned ? c.pinned.chatHash !== last.governed.playbookHash && c.pinned.callHash !== last.governed.playbookHash : null;
  // Compared within one channel (a call's hash may include its voice settings).
  const byChannel = (ch: string) => [...new Set(recs.filter((r) => r.channel === ch).map((r) => r.governed.playbookHash))];
  const hashes = [...byChannel("chat"), ...byChannel("call")];
  const changedChannels = ["chat", "call"].filter((ch) => byChannel(ch).length > 1);
  if (!changedChannels.length) return [result(id, "pass", "recorded", "info", null, { playbooks: hashes.length, editedSince })];
  const first = c.messages.find((m) => {
    const r = c.records.get(m.id);
    return r && changedChannels.includes(r.channel) && r.governed.playbookHash !== byChannel(r.channel)[0];
  });
  return [result(id, "fail", "recorded", "info", first?.id, { playbooks: hashes.length, editedSince })];
}

/** The pinned version's playbook hashes as the records compute them (lib/trace/build.ts playbookText). */
export function pinnedHashes(v: { playbook: Playbook; model: string; effort?: string | null; voiceSettings?: unknown }): { chatHash: string; callHash: string } {
  return { chatHash: playbookText(v).hash, callHash: playbookText(v, { call: true }).hash };
}
