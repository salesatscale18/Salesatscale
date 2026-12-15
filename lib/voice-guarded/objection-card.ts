/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), B1 (owner-approved, 28 Nov 2026):
 * objection cards arrive with the save. The up-front instructions of a test call keep the three safety cards (asks for
 * a person, upset, no approved answer) and a 5-line rule instead of the objection method and the other 11 objection
 * cards (objectionInstructions: done on the guarded profile's own output, never by editing lib/agent or
 * lib/voice-classic). When update_deal_state saves an open objection, its result gets an `objection_card` built here
 * from the SAME card data the agent's prompt uses (lib/agent/core/plays.ts effectivePlay, the seller's play facts,
 * the seller's approved answers, the attempts setting), in call wording (Classic's PLAYS_VOICE replacements). Since
 * 29 Nov 2026 (owner-approved) it has the chat card's shape (callObjectionCard): every move of the card as an option
 * with when it fits (lib/agent/v2/card-steps.ts stepWhen) and the ones already done marked, no single "do now"; the
 * buyer's words, the seller's facts, the matching approved answers, the price offer allowed now, and the answers left
 * in plain words (never a number, never "attempt" or "rung"). The `## Open objection` block at call start and the
 * stage block's "Paused" line use the same plain words. Pure except loadObjectionCard (reads the lead's latest quote).
 * Concessions last (owner-approved, 1 Dec 2026; live: on "too expensive, we only have 4,000" the agent went straight to
 * a discount): every move of a default call card carries its kind (understand, answer or concession: STEP_KINDS), and
 * the card says whether concessions are open (concessionsOpen): only once a move to understand and a move to answer
 * this objection are done, or the buyer asked for a discount or a smaller option, or no answers are left. While
 * closed, the price offer line says it is not available yet. The company decides (owner, 1 Dec 2026: "we have a
 * default, but the company decides"): a play the seller edited in the Playbook (effectivePlay own) is followed in the
 * seller's order with no kinds and no gate, and its price offer line is the one it had before the gate. The chat card
 * (chatObjectionCard and the rest below) is unchanged.
 * The value case first (owner, live test call of 4 Dec 2026: on "just too expensive" the agent offered the smaller first
 * step right after asking which kind it was): the default "Too expensive" card's answer move bundled "Budget: offer a
 * smaller first step (check_offer smaller_start)", so a concession counted as the answer and opened the gate. On a
 * call the default card's moves 2 and 4 are worded as lib/sales-core TOO_EXPENSIVE_VALUE_FIRST describes the order
 * (CALL_MOVES): move 2 (answer) is the value case only, and the smaller first step moves into move 4 (concession),
 * next to the discount as a trade. Same moves, numbers and kinds, so the gate above enforces understand, then the value
 * case, then concessions; a buyer who asks for a discount or a smaller option opens concessions at once, and a seller's
 * own card is followed as written. lib/agent/core/plays.ts (the shared card text) is not changed here.
 */
import { and, desc, eq, notInArray } from "drizzle-orm";
import type { Db } from "@/db/types";
import { quotes, type Playbook, type PlayKey, type StoredObjection } from "@/db/schema";
import { quoteNumberLabel } from "@/lib/quotes/numbers";
import { DEFAULT_PLAYS, effectivePlay, withQuestionBudget } from "@/lib/agent/core/plays";
import { callRoleOf, withCallRole } from "@/lib/agent/core/call-role";
import { objectionAttemptsOf, OBJECTION_PLAYS, readObjections } from "@/lib/agent/core/objections";
import { questionBudgetOf } from "@/lib/agent/core/stage";
import { applyVoiceReplacements, PLAYS_VOICE } from "@/lib/voice-classic/voice-block";
import { stepWhen } from "@/lib/agent/v2/card-steps";
import { cardDescription, describedStep } from "./wording";

/**
 * A default card's moves as a call words them where the shared text (lib/agent/core/plays.ts) bundles a concession
 * into an answer: by move number (1-based). Not used on a seller's own card. "Too expensive" (TOO_EXPENSIVE_VALUE_FIRST,
 * lib/sales-core): move 2 is the value case, move 4 the smaller first step or a discount as a trade.
 */
export const CALL_MOVES: Partial<Record<PlayKey, Readonly<Record<number, string>>>> = {
  too_expensive: {
    2: "Make the value case for that kind. Value not clear, a plain too expensive, or over their budget: set the price against what the problem costs them, in their own numbers or from approved information (what one failure or one lost day costs them). Another offer: say what this price includes that the other may not. No smaller step or discount in this move.",
    4: "Only if they still object after the value case: offer a smaller first step that still solves the main problem (check_offer smaller_start, with its lines), or a discount only as a trade (check_offer with the trade the buyer named, or next). Offer only what check_offer returns, one offer at a time. When the buyer accepts, make a new quote with its offer id.",
  },
};

/**
 * When those moves fit, as a call says it (lib/agent/v2/card-steps.ts CARD_STEP_WHEN otherwise): the value case also
 * when the buyer only repeats "too expensive"; the trade once the value case did not settle it, or when asked for.
 */
export const CALL_MOVES_WHEN: Partial<Record<PlayKey, Readonly<Record<number, string>>>> = {
  too_expensive: {
    2: "Once you know which kind it is, or when the buyer only repeats that it is too expensive.",
    4: "The buyer still objects after the value case, or asks for a discount or a smaller option, or names a trade. Needs a quote.",
  },
};

/** A default card's moves with the call's own wording of a move (CALL_MOVES) in place. */
export function callMoves(play: PlayKey, moves: readonly string[]): string[] {
  const own = CALL_MOVES[play];
  return own ? moves.map((m, n) => own[n + 1] ?? m) : [...moves];
}

/** The objection cards that stay up front on a test call: they need an immediate, correct reaction. */
export const SAFETY_PLAYS = ["asks_for_person", "handoff", "no_answer"] as const satisfies readonly PlayKey[];
/** The objection cards that come with the save instead. */
export const CARD_PLAYS: readonly PlayKey[] = OBJECTION_PLAYS.filter((k) => !(SAFETY_PLAYS as readonly string[]).includes(k));

/** The 5-line rule that replaces the objection method on a test call (`role`: the seller's "Who takes calls"). */
export const objectionRule = (role: string) => [
  "### Objections",
  "- When the buyer raises a doubt or an objection (the price, the timing, \"I need to think\", what they use today, a competitor, a bad experience), save it first: call update_deal_state with objection before you say anything.",
  "- The result's objection_card lists the card's moves, each with when it fits and the ones already done, what you may offer, the seller's approved answers and how many answers are left. Take the move that fits what the buyer just said, never one already done: one short acknowledgement, then one question or one answer per turn. Never argue.",
  "- The buyer leads: a buying signal ends the objection at once; a new objection replaces the old one; a question is answered first. Save it settled or dropped with update_deal_state when it ends.",
  "- Never repeat an answer you already gave, and never mention cards, steps or tries.",
  `- If no card fits: acknowledge it, ask what is behind it, answer only from approved information, then offer a time to come back or a short call with ${role}.`,
].join("\n");

/** The Sales plays header on a test call (the objection cards are no longer listed here). */
export const PLAYS_HEADER_TEST = "One card per situation. When what the buyer says matches a \"When\", follow that card in your own words, with this seller's products and approved facts, then return to the stage. \"Good move\" says what a good reply does and \"Avoid\" what not to do (a seller's own card may give an example instead: its form, never its words). The card for any other objection comes in the update_deal_state result when you save it.";

/** The voice-block lines about objections that the rule replaces. */
export const OBJECTION_VOICE_LINES = ["- An objection on a call", "- Record each objection while the call is on"] as const;

/** The "Paused" line of the stage block in plain words (lib/agent/core/stage.ts's own, swapped). */
const PAUSED = /^Paused: the buyer has an open objection \((.*)\)\. Take the next step of its card not yet used, unless the buyer moved on: a buying signal ends it at once\. Record it with update_deal_state objection \(settled or dropped when it ends\), then return to the stage\.$/m;
export const pausedPlain = (named: string) =>
  `Paused: the buyer has an open objection (${named}). Take the move of its card that fits what the buyer just said and is not done yet (the objection_card of your last save, or "Open objection"), unless the buyer moved on: a buying signal ends it at once. Save it with update_deal_state objection (settled or dropped when it ends), then return to the stage.`;

/** The stage block's "Paused" line in plain words (other text as it is). */
export const plainPausedLine = (block: string) => block.replace(PAUSED, (_m, named: string) => pausedPlain(named));

/** A section of the text from the line `start` to the next heading of the same or a higher level (exclusive). */
function section(text: string, start: string, level: number): { at: number; end: number } | null {
  const at = text.indexOf(`\n${start}`);
  if (at < 0) return null;
  const heads = new RegExp(`\\n#{1,${level}} `, "g");
  heads.lastIndex = at + 1 + start.length;
  const m = heads.exec(text);
  return { at: at + 1, end: m ? m.index + 1 : text.length };
}

/**
 * The up-front instructions of a test call with the objection method and the 11 non-safety objection cards out
 * (pure). A part that is not there (another version of the text) is left as it is and named in `missing`: the call
 * still starts (tests pin that nothing is missing on the golden inputs).
 */
export function objectionInstructions(text: string, playbook: Pick<Playbook, "callRole">): { text: string; missing: string[] } {
  let out = text;
  const missing: string[] = [];
  // 1. The method (### Objections … up to ### When the buyer needs time).
  const method = out.indexOf("\n### Objections\n");
  const after = method < 0 ? -1 : out.indexOf("\n### When the buyer needs time", method + 1);
  if (method < 0 || after < 0) missing.push("### Objections");
  else out = `${out.slice(0, method + 1)}${objectionRule(callRoleOf(playbook))}\n${out.slice(after)}`;
  // 2. The two voice-block lines about objections.
  for (const start of OBJECTION_VOICE_LINES) {
    const at = out.indexOf(`\n${start}`);
    if (at < 0) {
      missing.push(start);
      continue;
    }
    const end = out.indexOf("\n", at + 1);
    out = `${out.slice(0, at)}${end < 0 ? "" : out.slice(end)}`;
  }
  // 3. The Sales plays: the header line, and the cards of CARD_PLAYS out.
  const plays = section(out, "## Sales plays\n", 2);
  if (!plays) missing.push("## Sales plays");
  else {
    let body = out.slice(plays.at, plays.end);
    const head = /\nOne card per situation\.[^\n]*/.exec(body);
    if (head) body = `${body.slice(0, head.index)}\n${PLAYS_HEADER_TEST}${body.slice(head.index + head[0].length)}`;
    else missing.push("Sales plays header");
    for (const key of CARD_PLAYS) {
      const card = section(body, `### ${DEFAULT_PLAYS[key].title}\n`, 3);
      if (!card) {
        missing.push(DEFAULT_PLAYS[key].title);
        continue;
      }
      body = `${body.slice(0, card.at)}${body.slice(card.end)}`;
    }
    out = `${out.slice(0, plays.at)}${body.replace(/\n{3,}/g, "\n\n")}${out.slice(plays.end)}`;
  }
  return { text: out, missing };
}

/** Card text in call wording and plain words: the seller's role, Classic's call wording, "Last rungs" as "Finally". */
function plainStep(text: string, role: string): string {
  return applyVoiceReplacements(withCallRole(text, role), PLAYS_VOICE, "objection card")
    .replace(/\bLast rungs?:\s*/g, "Finally: ")
    .replace(/\bthe last rungs?\b/gi, "the final offers");
}

/** The words of a text, for matching an approved answer to the buyer's words (lower case, 4+ letters, no common words). */
const COMMON = new Set(["that", "this", "with", "have", "what", "your", "they", "them", "then", "than", "from", "will", "would", "just", "about", "there", "their", "it's", "dont", "don't", "were", "been", "much", "some", "more", "very", "really", "also", "into", "only", "when", "which", "where", "need", "want", "know", "think"]);
const wordsOf = (s: string) => new Set((s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}']{4,}/gu) ?? []).filter((w) => !COMMON.has(w)));

export type ApprovedAnswer = { objection: string; answer: string };

/**
 * The seller's approved answers for this concern: those whose objection words overlap the buyer's words or the
 * card's situation; none when none does (unrelated answers are never offered: the card then has no approved_answers).
 */
export function matchingAnswers(all: readonly ApprovedAnswer[], buyerWords: string, play: PlayKey): ApprovedAnswer[] {
  const usable = all.filter((a) => a.objection?.trim() && a.answer?.trim());
  const said = wordsOf(`${buyerWords} ${DEFAULT_PLAYS[play].title}`);
  const hits = usable.filter((a) => [...wordsOf(a.objection)].some((w) => said.has(w)));
  return hits;
}

/** How many more answers the agent may give, in plain words (never a number or "attempt"). */
export function triesLeftWords(attempts: number, max: number, role: string, overLimit = false): string {
  const last = `offer a time to come back to it; if they decline, offer a short call with ${role}`;
  if (overLimit || attempts > max) return `Do not argue this concern again: ${last}.`;
  const left = max - attempts;
  if (left <= 0) return `This is your last answer to this concern: if it does not settle it, ${last}.`;
  if (left === 1) return "One more answer, then offer a time to come back.";
  return "A couple more answers at most, then offer a time to come back.";
}

/** The lead's latest quote that still counts, as the price offer reads it. */
export type LatestQuote = { number: string; status: "ready" | "awaiting_approval" } | null;

/** Why concessions wait, in the price offer line while they are closed (data, not a script). */
export const NOT_YET = "first understand and answer the concern";

/**
 * What price offer is allowed now, by the concern, the quote and whether concessions are open (concessionsOpen; open
 * when not given, as before).
 */
export function priceOfferLine(play: PlayKey, q: LatestQuote, open = true): string {
  if (play !== "too_expensive") {
    return open
      ? "No price offer for this concern. A smaller first step or other terms only from approved information."
      : `No price offer for this concern. A smaller first step or other terms: not available yet (${NOT_YET}).`;
  }
  if (q?.status === "awaiting_approval") return `The team is checking a price on ${q.number}: offer nothing else on it now.`;
  if (!open) return `The price offer is not available yet (${NOT_YET}).`;
  if (!q) return "No quote yet: make the quote first, with no discount (the first quote never has one).";
  return `You may now call check_offer for ${q.number} with the trade the buyer named (or next). Offer only what it returns, one offer at a time; when the buyer accepts, make a new quote with its offer id. If they need more than check_offer returns, call create_quote with the discount they need: it waits for the team's approval, which is the real request.`;
}

/**
 * What a move of a card does: "understand" (find out what is behind the concern, or check where it stands),
 * "answer" (answer it from approved information) or "concession" (a discount or check_offer, a smaller or safer
 * start, a time to come back or schedule_follow_up, a call with the team or request_callback, the last moves).
 */
export type StepKind = "understand" | "answer" | "concession";

/**
 * The kind of each move of the default cards (lib/agent/core/plays.ts DEFAULT_PLAYS, same order; tests pin the
 * lengths). The safety plays have no entry (their cards are up front; their moves count as "answer").
 */
export const STEP_KINDS: Partial<Record<PlayKey, readonly StepKind[]>> = {
  // 1 which kind of price concern; 2 answer that kind; 3 "is anything else in the way?"; 4 check_offer; 5 approval request; 6 come back, a call.
  too_expensive: ["understand", "answer", "understand", "concession", "concession", "concession"],
  // 1 what is behind it; 2 go to that play; 3 someone else decides: a summary; 4 smaller or safer start; 5 schedule_follow_up; 6 a call.
  need_to_think: ["understand", "answer", "answer", "concession", "concession", "concession"],
  // 1 timing or priority; 2 what waiting costs; 3 come back later (schedule_follow_up); 4 no follow-up: thank them.
  not_now: ["understand", "answer", "concession", "answer"],
  // 1 what it must answer; 2 answer it now; 3 the approved item; 4 a time to hear what they thought.
  send_info: ["understand", "answer", "answer", "concession"],
  // 1 what they would improve; 2 the gap they named; 3 the usual gap, as a question; 4 start alongside; 5 never criticise.
  existing_solution: ["understand", "answer", "answer", "concession", "answer"],
  // 1 what matters most; 2 one difference; 3 no claims about the competitor; 4 price: "Too expensive".
  competitor: ["understand", "answer", "answer", "answer"],
  // 1 what worries them; 2 the matching proof; 3 a small first step; 4 does that answer it.
  proof: ["understand", "answer", "concession", "understand"],
  // 1 who decides; 2 a summary for them; 3 a short call with them; 4 a time to come back (schedule_follow_up).
  someone_else_decides: ["understand", "answer", "concession", "concession"],
  // 1 what went wrong; 2 what is different; 3 a small first step or a guarantee; 4 does that change the picture.
  tried_failed: ["understand", "answer", "concession", "understand"],
  // 1 what worries them most; 2 what the seller does; 3 the smallest start; 4 does that sound manageable.
  complicated: ["understand", "answer", "concession", "understand"],
  // 1 what they want to be able to do; 2 the real terms; 3 a smaller or shorter start; 4 a call to discuss terms.
  locked_in: ["understand", "answer", "concession", "concession"],
};

/**
 * The kind of move `n` (1-based) of a default card (STEP_KINDS). A seller's own (edited) card has no kinds: the
 * company decides how its objections are handled, so its moves are followed in its own order.
 */
export function stepKindOf(play: PlayKey, n: number): StepKind {
  return STEP_KINDS[play]?.[n - 1] ?? "answer";
}

/** The buyer asked for a discount or a smaller option in their own words (not "too expensive" alone). */
const ASKS_CONCESSION = /\b(discounts?|cheaper|better (price|deal|offer)|lower (the )?price|reduce the price|price (cut|reduction)|special (price|offer|deal)|any flexibility|negotiate|(do|anything|something) (on|with|about) the price|smaller (package|plan|start|option|order|set|version|one)|start (small|smaller|with less)|fewer (units|sensors|items|licen[cs]es|seats)|a pilot|a trial)\b|הנחה|הנחות|זול יותר|מחיר טוב יותר|להוריד את המחיר|להוריד מחיר|חבילה קטנה|משהו קטן יותר|להתחיל בקטן/i;

/** Whether the buyer's words ask for a discount or a smaller option (simple keyword match; English and Hebrew). */
export function asksForConcession(words: string): boolean {
  return ASKS_CONCESSION.test(words);
}

/**
 * Whether the concessions of this objection are open, with a short data reason: once a move to understand and a move
 * to answer it are done (a card without one of those kinds needs only the other), or the buyer asked for a discount or
 * a smaller option, or no answers are left (the seller's limit reached).
 */
export function concessionsOpen(o: {
  kinds: readonly StepKind[]; done: readonly number[]; words: string; attempts: number; max: number; overLimit?: boolean;
}): { open: boolean; reason: string } {
  if (asksForConcession(o.words)) return { open: true, reason: "the buyer asked for a discount or a smaller option" };
  if (o.overLimit || o.attempts >= o.max) return { open: true, reason: "no answers left for this concern" };
  const doneKinds = new Set(o.done.map((n) => o.kinds[n - 1]).filter(Boolean));
  const needed = (["understand", "answer"] as const).filter((k) => o.kinds.includes(k) && !doneKinds.has(k));
  if (!needed.length) return { open: true, reason: "a move to understand and a move to answer this concern are done" };
  return { open: false, reason: `not yet: no move to ${needed.join(" and no move to ")} this concern done yet` };
}

export type ObjectionCardInput = {
  play: PlayKey;
  words: string;
  /** The card moves already taken before this save (1-based, as stored). */
  done: readonly number[];
  attempts: number;
  /** The tool's note said there was nothing left (over the seller's setting). */
  overLimit?: boolean;
  playbook: Pick<Playbook, "plays" | "questionBudget" | "callRole" | "objectionAttempts" | "objections">;
  quote: LatestQuote;
};

/**
 * The objection card a test call's model gets with a save: the SAME shape as the chat card (every move of the card as
 * an option with when it fits, the ones done marked, no single "do now"), in call wording and plain words.
 */
export type CallObjectionCard = {
  concern: string;
  buyer_words: string;
  /**
   * Every move of the card, in order: its number (what update_deal_state objection.step takes), what it does (call
   * wording, a default card's quoted questions as descriptions), when it fits (a default card; null for a seller's own
   * card), its kind (a default card only; absent on a seller's own card), and whether it was taken already.
   */
  steps: { step: number; move: string; when: string | null; kind?: StepKind; done: boolean }[];
  /**
   * Whether the concession moves (and the price offer) may be used now (concessionsOpen), and why, as data. A default
   * card only: absent on a seller's own card (followed in the seller's order, no gate).
   */
  concessions_open?: boolean;
  concessions_reason?: string;
  /**
   * W2 (test calls): a default card's example and "not this" as descriptions (lib/voice-guarded/wording.ts), no
   * quotable sentence; a seller's own card gives its own `example` and `not_this` instead.
   */
  good_move?: string;
  avoid?: string;
  example?: string;
  not_this?: string;
  seller_facts: string | null;
  /** Only the seller's answers that match this concern; absent when none does. */
  approved_answers?: { buyer_says: string; answer: string }[];
  /** The call's own price offer line (priceOfferLine: the check_offer instructions for "Too expensive"; not yet while concessions are closed). */
  price_offer: string;
  /** How many more answers may try to settle it, in plain words (never a number). */
  answers_left: string;
  /** What comes once no answers are left. */
  after_last: string;
  when_it_ends: string;
};

/** The card data both cards share (pure): the card in effect, its moves before wording, the role, the matching answers. */
function cardParts(i: ObjectionCardInput) {
  const role = callRoleOf(i.playbook);
  const { card: raw, own, content } = effectivePlay(i.playbook, i.play);
  const moves = own ? raw.do : withQuestionBudget(raw.do, questionBudgetOf(i.playbook));
  const answers = matchingAnswers(i.playbook.objections ?? [], i.words, i.play);
  return { role, raw, own, content, moves, max: objectionAttemptsOf(i.playbook), answers, described: cardDescription(i.play, raw, own) };
}

/** The objection card for a save on a test call (pure). */
export function callObjectionCard(i: ObjectionCardInput): CallObjectionCard {
  const { role, raw, own, content, moves, max, answers, described } = cardParts(i);
  // W3: a default card's quoted questions in its steps as descriptions. A seller's own card keeps its own words; a step
  // it copied from the default word for word is the default's sentence and is described (as W2's example / not this).
  const defaultSteps: readonly string[] = DEFAULT_PLAYS[i.play].do;
  // The value case first: a default card's moves as the call words them (CALL_MOVES); a seller's own card as written.
  const steps = (own ? moves : callMoves(i.play, moves)).map((s) => (own && !defaultSteps.includes(s) ? plainStep(s, role) : describedStep(plainStep(s, role))));
  // Concessions last on a default card only; a seller's own card is followed in its order (a move copied word for word
  // from the default card does not bring the gate back).
  const kinds = own ? null : moves.map((_, n) => stepKindOf(i.play, n + 1));
  const gate = kinds ? concessionsOpen({ kinds, done: i.done, words: i.words, attempts: i.attempts, max, overLimit: i.overLimit }) : null;
  return {
    concern: DEFAULT_PLAYS[i.play].title,
    buyer_words: i.words,
    steps: steps.map((move, n) => {
      const when = (own ? null : CALL_MOVES_WHEN[i.play]?.[n + 1]) ?? stepWhen(i.play, n + 1, own);
      return { step: n + 1, move, when: when === null ? null : plainStep(when, role), ...(kinds ? { kind: kinds[n] } : {}), done: i.done.includes(n + 1) };
    }),
    ...(gate ? { concessions_open: gate.open, concessions_reason: gate.reason } : {}),
    ...(described ?? { example: plainStep(raw.example, role), not_this: plainStep(raw.notThis, role) }),
    seller_facts: content || null,
    ...(answers.length ? { approved_answers: answers.map((a) => ({ buyer_says: a.objection, answer: a.answer })) } : {}),
    price_offer: priceOfferLine(i.play, i.quote, gate?.open ?? true),
    answers_left: triesLeftWords(i.attempts, max, role, i.overLimit),
    after_last: `Offer a time to come back to it; if they decline, offer a short call with ${role}.`,
    when_it_ends: "A buying signal ends it at once; a new objection replaces it. Save it settled or dropped with update_deal_state when it ends.",
  };
}

/**
 * The card for an update_deal_state result on a test call (the tool's own result), or null: no objection saved, or it
 * is not open, or it has no card (an older row with no play). `input.step`: the move the model named in this save, the
 * one its reply takes now: not marked done, unless the tool said it was taken before.
 */
export function callCardForSave(
  result: Record<string, unknown>, input: { step: number | null; words: string }, playbook: ObjectionCardInput["playbook"], quote: LatestQuote,
): CallObjectionCard | null {
  const inputStep = input.step;
  const rec = result.objection_recorded as { play?: unknown; status?: unknown; steps_used?: unknown; attempts?: unknown } | undefined;
  if (!rec || rec.status !== "open" || typeof rec.play !== "string" || !(rec.play in DEFAULT_PLAYS)) return null;
  const note = typeof result.objection_note === "string" ? result.objection_note : "";
  const steps = Array.isArray(rec.steps_used) ? rec.steps_used.map(Number).filter(Number.isInteger) : [];
  const repeated = /was already used for this objection/.test(note);
  const done = inputStep !== null && !repeated ? steps.filter((s) => s !== inputStep) : steps;
  return callObjectionCard({
    play: rec.play as PlayKey, words: input.words.trim(), done, attempts: Number(rec.attempts) || 0, overLimit: /No attempts left for this objection/.test(note), playbook, quote,
  });
}

/** The lead's latest quote that still counts (not replaced or cancelled), by its label ("Q-1001", a test quote "T-1") with its state. */
export async function latestQuoteOf(db: Db, accountId: string, leadId: string): Promise<LatestQuote> {
  const [q] = await db.select({ number: quotes.number, isTest: quotes.isTest, status: quotes.status }).from(quotes)
    .where(and(eq(quotes.accountId, accountId), eq(quotes.leadId, leadId), notInArray(quotes.status, ["replaced", "cancelled", "draft"])))
    .orderBy(desc(quotes.createdAt), desc(quotes.number)).limit(1);
  if (!q) return null;
  return { number: quoteNumberLabel(q.number, q.isTest), status: q.status === "awaiting_approval" ? "awaiting_approval" : "ready" };
}

/**
 * The `## Open objection` block at call start in the same plain words (pure): the open objection's card as the save
 * gives it (the moves with when each fits and the done ones marked, the answers left), and the earlier ones by name and
 * state only. "" when nothing is open and nothing came before.
 */
export function openObjectionPlain(raw: readonly StoredObjection[] | null | undefined, playbook: ObjectionCardInput["playbook"], quote: LatestQuote): string {
  const all = readObjections(raw);
  const open = all.find((o) => o.status === "open");
  const others = all.filter((o) => o !== open);
  const lines: string[] = [];
  if (open) {
    lines.push("## Open objection");
    if (open.play) {
      const c = callObjectionCard({ play: open.play, words: open.words, done: open.steps, attempts: open.attempts, playbook, quote });
      lines.push(`${c.concern}${open.words ? `, in the buyer's words: "${open.words}"` : ""}.`);
      const gated = c.concessions_open !== undefined;
      lines.push(gated
        ? "Its moves, each with when it fits and its kind: take the one that fits what the buyer says now, never one already done."
        : "Its moves, each with when it fits: take the one that fits what the buyer says now, never one already done.");
      for (const m of c.steps) lines.push(`- ${m.done ? "Done already: " : ""}${m.move}${m.when ? ` (When: ${m.when})` : ""}${m.kind ? ` (Kind: ${m.kind})` : ""}`);
      if (gated) lines.push(`Concessions open: ${c.concessions_open ? "yes" : "no"} (${c.concessions_reason}).`);
      if (c.seller_facts) lines.push(`This seller's facts: ${c.seller_facts}`);
      if (c.approved_answers?.length) lines.push(`Approved answers: ${c.approved_answers.map((a) => `"${a.buyer_says}" -> ${a.answer}`).join(" ")}`);
      lines.push(`Price offer: ${c.price_offer}`);
      lines.push(`Answers left: ${c.answers_left}`);
      lines.push(`After the last answer: ${c.after_last}`);
      lines.push("The buyer leads: a buying signal ends it at once, a new objection replaces it, a question is answered first.");
    } else {
      lines.push(`"${open.words}". Handle it as the objection rule says and save it with update_deal_state objection.`);
    }
  }
  if (others.length) {
    lines.push(`Earlier objections: ${others.map((o) => `${o.play ? DEFAULT_PLAYS[o.play].title : `"${o.words}"`} (${o.status})`).join("; ")}. If the buyer raises one again, do not repeat an answer you already gave.`);
  }
  return lines.join("\n");
}

/**
 * update_deal_state's result as a test call's model gets it with a card: `objection_card` added; the note (its plain
 * words are in the card's tries_left) and the step numbers of objection_recorded out.
 */
export function withObjectionCard(forModel: Record<string, unknown>, card: CallObjectionCard): Record<string, unknown> {
  const { objection_note: _note, ...rest } = forModel;
  void _note;
  const rec = rest.objection_recorded;
  const recOut = rec && typeof rec === "object"
    ? Object.fromEntries(Object.entries(rec as Record<string, unknown>).filter(([k]) => k !== "steps_used" && k !== "attempts"))
    : rec;
  return { ...rest, ...(recOut !== undefined ? { objection_recorded: recOut } : {}), objection_card: card };
}

/** The input of a save's objection argument: the move named and the buyer's words (null when there is none). */
export function objectionArg(args: unknown): { step: number | null; words: string } | null {
  const o = args && typeof args === "object" ? (args as { objection?: unknown }).objection : null;
  if (!o || typeof o !== "object") return null;
  const { step, buyer_words: words } = o as { step?: unknown; buyer_words?: unknown };
  return { step: Number.isInteger(step) ? (step as number) : null, words: typeof words === "string" ? words : "" };
}

/** The card for a save on a call (reads the lead's latest quote), or null. */
export async function loadObjectionCard(
  db: Db, a: { accountId: string; leadId: string; playbook: ObjectionCardInput["playbook"]; result: Record<string, unknown>; args: unknown },
): Promise<CallObjectionCard | null> {
  const input = objectionArg(a.args);
  if (!input || !a.result.objection_recorded) return null;
  const quote = await latestQuoteOf(db, a.accountId, a.leadId);
  return callCardForSave(a.result, input, a.playbook, quote);
}

/** The lines of lib/agent/core/objections.ts openObjectionText (after the heading), as Classic shows them. */
const OPEN_BLOCK_LINE = /^(?:.*Attempts used: \d+ of \d+\.$|Its card, steps already used marked \[used\]: |No attempts left: |Take the first step not yet used|".*"\. Handle it with the matching card|Earlier objections: )/;

/**
 * Replaces Classic's open-objection block (its "## Open objection" heading and the lines openObjectionText writes, or
 * a lone "Earlier objections" line) with the plain one. Nothing else moves; no block: the text as it is.
 */
export function withPlainOpenObjection(text: string, plain: string): string {
  const lines = text.split("\n");
  let at = lines.indexOf("## Open objection");
  if (at < 0) at = lines.findIndex((l) => l.startsWith("Earlier objections: "));
  if (at < 0) return text;
  let end = lines[at] === "## Open objection" ? at + 1 : at;
  while (end < lines.length && OPEN_BLOCK_LINE.test(lines[end])) end++;
  return [...lines.slice(0, at), ...(plain ? plain.split("\n") : []), ...lines.slice(end)].join("\n");
}

// ---------------------------------------------------------------------------
// The chat card (V2 chat, lib/agent/v2/switch.ts). An addition only: nothing above changes, so calls are as before.
// The SAME card data (effectivePlay, the question budget, the call role, the seller's facts and approved answers,
// the attempts setting) and, for a default card, the same descriptions (wording.ts describedStep, cardDescription), in
// chat wording (no call replacements): every step as an option with when it fits, the steps done marked, no single
// "do now". A seller's own card: its "When" line and its text as saved (owner, 12 Dec 2026).
// ---------------------------------------------------------------------------

export type ChatObjectionCard = {
  concern: string;
  /** A seller's own card only: its "When" sentence, as written (owner, 12 Dec 2026). */
  when?: string;
  buyer_words: string;
  /** Every step of the card, in order: what it does, when it fits (a default card), and whether it was taken already. */
  steps: { step: number; move: string; when: string | null; action?: "check_offer"; done: boolean }[];
  good_move?: string;
  avoid?: string;
  example?: string;
  not_this?: string;
  seller_facts: string | null;
  approved_answers?: { buyer_says: string; answer: string }[];
  /** What the price allows now for this concern (data). */
  price_offer: string;
  /** Answers that try to settle it still allowed (the seller's attempts per objection minus those used). */
  answers_left: number;
  /** What follows once no answers are left. */
  after_last: string;
};

/** The price offer allowed now, by the concern and the quote, as a fact for the chat card. */
export function chatPriceOffer(play: PlayKey, q: LatestQuote): string {
  if (play !== "too_expensive") return "none for this concern";
  if (!q) return "no quote yet: check_offer needs a quote, and the first quote has no discount";
  if (q.status === "awaiting_approval") return `the team is checking a price on ${q.number}: nothing else on it now`;
  return `check_offer is allowed on ${q.number}`;
}

/**
 * The chat card for a save (pure). `stepWhen`: when a step of a default card fits (lib/agent/v2/card-steps.ts),
 * passed in so this module stays free of chat text.
 */
export function chatObjectionCard(i: ObjectionCardInput & { stepWhen: (play: PlayKey, n: number, own: boolean) => string | null }): ChatObjectionCard {
  const { role, raw, own, content, moves, max, answers, described } = cardParts(i);
  // A seller's own card is the company's text as saved (owner, 12 Dec 2026): its "When" line, and every move, example
  // and "not this" as written, even one equal to the default card's (never our description of it). A default card: as
  // before (its quoted questions described, its example and "not this" as good_move and avoid).
  const steps = moves
    .map((s) => withCallRole(s, role))
    .map((s) => (own ? s : describedStep(s)));
  // The card's action moves (design three, 3.3; lib/agent/core/plays.ts cardActs): an offer move carries
  // `action: "check_offer"`, and the price offer follows the card, not the play's name: a card that opens an offer
  // gets the "Too expensive" texts (chatPriceOffer), one that does not gets "none on this card" (O3).
  const { acts, offer } = effectivePlay(i.playbook, i.play);
  return {
    concern: DEFAULT_PLAYS[i.play].title,
    ...(own ? { when: withCallRole(raw.when, role) } : {}),
    buyer_words: i.words,
    steps: steps.map((move, n) => ({ step: n + 1, move, when: i.stepWhen(i.play, n + 1, own), ...(acts[n]?.kind === "offer" ? { action: "check_offer" as const } : {}), done: i.done.includes(n + 1) })),
    ...(own || !described ? { example: withCallRole(raw.example, role), not_this: withCallRole(raw.notThis, role) } : described),
    seller_facts: content || null,
    ...(answers.length ? { approved_answers: answers.map((a) => ({ buyer_says: a.objection, answer: a.answer })) } : {}),
    price_offer: offer ? chatPriceOffer("too_expensive", i.quote) : "none on this card",
    answers_left: i.overLimit ? 0 : Math.max(0, max - i.attempts),
    after_last: `a time to come back (schedule_follow_up), then a call with ${role} (request_callback)`,
  };
}

/**
 * The chat card for an update_deal_state result (the tool's own result), or null: no objection saved, not open, a
 * safety play (its card is up front), or no card (an older row). As cardForSave: the move named in this save is
 * marked done, unless the tool said it was used before.
 */
export function chatCardForSave(
  result: Record<string, unknown>, input: { step: number | null; words: string }, playbook: ObjectionCardInput["playbook"], quote: LatestQuote,
  stepWhen: (play: PlayKey, n: number, own: boolean) => string | null,
): ChatObjectionCard | null {
  const rec = result.objection_recorded as { play?: unknown; status?: unknown; steps_used?: unknown; attempts?: unknown } | undefined;
  if (!rec || rec.status !== "open" || typeof rec.play !== "string" || !CARD_PLAYS.includes(rec.play as PlayKey)) return null;
  const note = typeof result.objection_note === "string" ? result.objection_note : "";
  const done = Array.isArray(rec.steps_used) ? rec.steps_used.map(Number).filter(Number.isInteger) : [];
  return chatObjectionCard({
    play: rec.play as PlayKey, words: input.words.trim(), done, attempts: Number(rec.attempts) || 0,
    overLimit: /No attempts left for this objection/.test(note), playbook, quote, stepWhen,
  });
}
