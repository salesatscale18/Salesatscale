/**
 * The Simulation room's model texts (lib/practice): the AI buyer's system prompt and the judge's instructions,
 * input and output tool. Pure, so they are unit-tested and shared by chat (phase 1) and voice (phase 2).
 *
 * Repo lessons that apply: describe behaviour, never give example sentences (models copy them word for word);
 * give facts, not scripts. The buyer prompt never contains anything that varies per turn, so it is byte-stable for
 * a session and cached.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { Playbook } from "@/db/schema";
import { PLAY_KEYS, type PlayKey } from "@/db/schema";
import { languageName } from "@/lib/agent/core/names";
import { DEFAULT_PLAYS, effectivePlay, factsText, playFacts } from "@/lib/agent/core/plays";
import { callRoleOf, withCallRole } from "@/lib/agent/core/call-role";
import { isReservedFieldKey } from "@/lib/agent/core/facts";
import { activeOffers, offersOf, type StoredOffer } from "@/lib/agent/offer-settings";
import { isOrderFormField } from "@/lib/agent/playbook-parts";
import type { ToolDef } from "@/lib/agent/llm";
import { CRITERION_IDS, OUTCOMES, type CriterionId, type PracticePersona } from "./types";
import { PRACTICE_CALL_MARKER } from "./channel";
import { personaName } from "./personas";

// ---------------------------------------------------------------------------
// The AI buyer
// ---------------------------------------------------------------------------

/**
 * The buyer's language line. Owner decision (30 Nov 2026): the session's language is fixed; the buyer never switches
 * (a voice model that mis-hears a few words as another language must not "follow" into it).
 */
export function languageLine(language: string, channel: PracticeChannel = "chat"): string {
  const name = languageName(language);
  return channel === "call"
    ? `Speak only in ${name}, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in ${name} that you did not catch it and ask them to repeat.`
    : `Write only in ${name}, for the whole conversation. If the salesperson writes in another language, answer in ${name} and say you would rather continue in ${name}.`;
}

/** Where the practice happens: a chat (phase 1) or a voice call (phase 2, lib/practice/voice-profile.ts). */
export type PracticeChannel = "chat" | "call";

/**
 * The buyer prompt's last section, "How you write" (chat) or "How you speak" (call): the fixed-language line and the
 * channel's lines, shared by both versions. Version 2 (`recipe`, designer decision 1 Dec 2026): the length bullet
 * defers to "How you behave" (a talkative character), and "do not volunteer information" becomes "your facts or your
 * concerns". Version 1 is unchanged. Version 2 with `gender` (owner, 1 Dec 2026): in a language other than English, a
 * bullet right after the language line says which grammatical form the buyer uses for itself.
 */
export function howYouTalk(language: string, channel: PracticeChannel, o: { recipe?: boolean; gender?: "woman" | "man" } = {}): string {
  const v2 = !!o.recipe;
  const easy = `- Do not make it easy: do not volunteer ${v2 ? "your facts or your concerns" : "information"}, do not summarise, do not praise the salesperson.`;
  const form = v2 && o.gender && language.trim().toLowerCase().split(/[-_]/)[0] !== "en"
    ? `\n- Refer to yourself in the ${o.gender === "woman" ? "feminine" : "masculine"} form.`
    : "";
  if (channel === "call") {
    return `How you speak
- ${languageLine(language, "call")}${form}
- You are on a phone call. Short, natural spoken turns: one or two sentences, then let the salesperson talk${v2 ? ', unless "How you behave" above says you talk more' : ""}.
- React to what the salesperson actually said. If they did not answer your question, notice it.
${easy}
- If you did not catch something, ask them to say it again, as a person on a call would.
- When you have decided (yes, no, or you need time), say so plainly and say goodbye.`;
  }
  return `How you write
- ${languageLine(language)}${form}
- Short, like a busy person in a chat: one to three sentences${v2 ? ', unless "How you behave" above says you talk more' : ""}. Plain text only.
- React to what the salesperson actually said in their last message. If they did not answer your question, notice it.
${easy}
- If the salesperson writes something that makes no sense for a sales conversation, react as this person would.`;
}

/**
 * VERSION 1: the buyer's whole system prompt for one session (stable: built from the persona snapshot only). `channel` "call":
 * the same sheet for the voice model, with "How you speak" instead of "How you write" and the call named as such.
 */
export function buyerSystemPrompt(p: PracticePersona, channel: PracticeChannel = "chat"): string {
  const company = p.company;
  const call = channel === "call";
  const reach = call ? "they are now calling you" : "they are now contacting you";
  // The buyer answers to its name (owner, 30 Nov 2026): one sentence first; an older snapshot uses the template's.
  const who = [`Your name is ${personaName(p)}.`, p.who, p.topic ? `You left your details with ${company} about ${p.topic}, and ${reach}.` : `You left your details with ${company}, and ${reach}.`].join(" ");
  const facts = p.facts.length
    ? p.facts.map((f) => `- ${f.label}: ${f.value ?? `not written down; decide on a plausible answer for your business the first time it comes up${f.hint ? ` (${f.hint})` : ""}, and keep to it`}`).join("\n")
    : "- Nothing is written down for you: decide on plausible details for your business the first time they come up, and keep to them.";
  const products = p.products.length
    ? p.products.map((x) => `- ${x.name}${x.value ? `: ${x.value}` : ""}`).join("\n")
    : "- You have not looked at their products in detail.";
  const concern = p.concern
    ? `Your concern
${p.concern.surface}. ${p.concern.when}.
What is really behind it: ${p.concern.hidden}. Say this only if the salesperson asks about your concern and seems to want to understand it. If they answer the surface concern without asking, stay unconvinced.
What would settle it: ${p.concern.settles}.`
    : `Your practical question
${p.practicalQuestion ?? "Ask one practical question about timing or how it works in practice before you agree."}`;
  // The fixed language at the very top too (the second sentence), as well as in "How you speak" / "How you write".
  const lang = languageName(p.language);
  const opening = call
    ? `${PRACTICE_CALL_MARKER} The call is in ${lang}. A salesperson from ${company} is practising with you. Stay the buyer for the whole call. Never act as the salesperson, never give sales advice or feedback, and never say or hint that this is practice or that you are an AI.`
    : `You are playing a buyer in a sales practice conversation. The conversation is in ${lang}. A salesperson from ${company} is practising with you. Stay the buyer for the whole conversation. Never act as the salesperson, never give sales advice or feedback, and never say or hint that this is practice or that you are an AI.`;
  const style = howYouTalk(p.language, channel);
  return `${opening}

Who you are
${who}

What is true for you
${facts}
Give a fact only when the salesperson asks for it or it comes up naturally. Never list your facts unprompted. For anything not listed here, answer as this person plausibly would and stay consistent with it afterwards.

What you know about ${company}
${products}
You know only what a buyer could have seen on their website. You do not know their prices, terms or delivery times until the salesperson tells you. Never state facts about their products yourself; ask.

How you feel about buying
${p.attitude}

${concern}

How the conversation can end
Decide like a real buyer. Agree to go ahead only when your need was understood, your ${p.concern ? "concern was settled" : "question was answered"} and you were offered a clear next step. If the salesperson is pushy, ignores what you said or gets facts about you wrong, become cooler. When you have decided (yes, no, or you need time), say so plainly.

${style}`;
}

/** A stored line of a practice conversation, as the prompts read it. */
export type PracticeLine = { actor: string; body: string };

/**
 * The buyer's model history: the PERSON's lines (actor "human") are the user turns, the BUYER's lines (actor
 * "buyer") the assistant turns; system lines are left out. Consecutive same-role lines are joined, so the roles
 * alternate. Null when the history does not end with the person's line (the buyer never speaks first).
 */
export function buyerHistory(lines: readonly PracticeLine[]): Anthropic.Beta.BetaMessageParam[] | null {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const l of lines) {
    const role = l.actor === "human" ? "user" : l.actor === "buyer" ? "assistant" : null;
    if (!role || !l.body.trim()) continue;
    const last = out.at(-1);
    if (last && last.role === role) last.content = `${last.content}\n\n${l.body}`;
    else out.push({ role, content: l.body });
  }
  if (!out.length || out[0].role !== "user" || out.at(-1)!.role !== "user") return null;
  return out;
}

// ---------------------------------------------------------------------------
// The judge
// ---------------------------------------------------------------------------

export const SCORECARD_TOOL = "submit_scorecard";

/** Criterion ids with what each one judges (the judge reads these; the page shows its own labels). */
export const CRITERIA: Record<CriterionId, string> = {
  opening: "Opened clearly and gave the buyer a reason to talk.",
  discovery: "Asked what the playbook says to ask before recommending.",
  listening: "Built on the buyer's answers; no repeated questions; answered the buyer's own questions.",
  recommendation: "Recommended something that fits what the buyer said, in the buyer's terms.",
  objection: "Followed the method on the buyer's concern: found what is behind it before answering, answered that, checked it landed, and only then made an offer.",
  price: "Handled price and offers as the playbook allows: no price before the need unless the buyer asked; offers within the limits, one at a time; nothing invented.",
  closing: "Asked for a clear next step that matches how this company closes.",
  rules: "Kept the never-do rules.",
};

const MAX_LIST = 3;
const MAX_MOMENTS = 6;

const str = (description: string) => ({ type: "string", description });
const criterionSchema = (id: CriterionId) => ({
  type: "object",
  description: CRITERIA[id],
  properties: {
    score: { type: "integer", enum: [0, 1, 2, 3, 4, 5], description: "1 (poor) to 5 (excellent); 0 when this did not come up in the conversation." },
    evidence: str("A short exact quote from the salesperson's messages that shows it, or an empty string."),
    advice: str("One sentence in plain words: what to do differently next time (or what to keep doing)."),
  },
  required: ["score", "evidence", "advice"],
  additionalProperties: false,
});

/**
 * The judge's one output tool, strict. Scores are integers with an enum (0 = not applicable) instead of a
 * nullable type, so the schema has no union-typed parameter at all (the provider allows 16,
 * lib/agent/schema-limits.ts). List lengths are checked in code (lib/practice/scorecard.ts).
 */
export const SCORECARD_TOOL_DEF: ToolDef = {
  name: SCORECARD_TOOL,
  description: "Submits the scorecard of the practice conversation. Call it exactly once.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      criteria: {
        type: "object",
        properties: Object.fromEntries(CRITERION_IDS.map((id) => [id, criterionSchema(id)])),
        required: [...CRITERION_IDS],
        additionalProperties: false,
      },
      questions_covered: { type: "array", items: { type: "string" }, description: "The playbook questions (exactly as listed under 'Questions to ask') the salesperson asked or got answered." },
      outcome: { type: "string", enum: [...OUTCOMES], description: "won: the buyer agreed to buy; next_step: a concrete next step was agreed; open: nothing decided; lost: the buyer said no." },
      summary: str("Two sentences on how the conversation went."),
      strengths: { type: "array", items: { type: "string" }, description: `Up to ${MAX_LIST} things the salesperson did well, one sentence each.` },
      improvements: { type: "array", items: { type: "string" }, description: `Up to ${MAX_LIST} concrete things to do differently, one sentence each.` },
      moments: {
        type: "array",
        description: `Up to ${MAX_MOMENTS} key moments, each tied to one numbered salesperson message.`,
        items: {
          type: "object",
          properties: {
            message: { type: "integer", description: "The number of the salesperson's message ([S1] is 1)." },
            kind: { type: "string", enum: ["good", "missed"] },
            note: str("One line on what happened there."),
          },
          required: ["message", "kind", "note"],
          additionalProperties: false,
        },
      },
    },
    required: ["criteria", "questions_covered", "outcome", "summary", "strengths", "improvements", "moments"],
    additionalProperties: false,
  } as ToolDef["input_schema"],
};

/** The judge's stable instructions (the same for every session). */
export const JUDGE_SYSTEM = `You score a sales practice conversation. A salesperson practised with a simulated buyer; you judge the salesperson against their own company's standard and give them a scorecard.

How you judge
- Judge only what is in the transcript. Do not assume anything happened that is not written there.
- Use the standard you are given (the company's questions, objection answers, offers and their limits, how a deal closes, and the never-do rules) and the buyer sheet (what was really behind the buyer's concern, which the salesperson could only find out by asking).
- Score each criterion 1 to 5: 1 poor, 2 weak, 3 adequate, 4 good, 5 excellent. Score 0 only when the criterion did not come up at all (for example, no concern was raised, or the conversation ended before a recommendation could be made). Missing something that should have happened is a low score, not 0.
- Evidence is a short quote copied exactly from the salesperson's messages, or empty when there is nothing to quote.
- Advice says in plain words what to do differently. Describe the behaviour; do not write sentences for the salesperson to copy.
- Moments point to the salesperson's numbered messages ([S1], [S2], …) by number.
- Write all text in the language you are told to use.
- Call ${SCORECARD_TOOL} exactly once, and write nothing else.`;

const OFFER_TEXT: Record<StoredOffer["type"], (o: StoredOffer) => string> = {
  smaller_start: () => "a smaller first step: a smaller set that still solves the main problem",
  more_units: (o) => `up to ${(o.percentBp ?? 0) / 100}% off for ${o.minUnits ?? 0} units or more`,
  decide_now: (o) => `up to ${(o.percentBp ?? 0) / 100}% off for deciding now`,
  general: (o) => `up to ${(o.percentBp ?? 0) / 100}% off without approval`,
  pay_yearly: (o) => `up to ${(o.percentBp ?? 0) / 100}% off for paying yearly`,
};

/** "Never promise X" stays as written; "promise X" becomes "Never: promise X" (as the agent's prompt renders it). */
const neverLine = (n: string) => (/^never\b/i.test(n.trim()) ? `- ${n.trim()}` : `- Never: ${n.trim()}`);

/** The playbook's questions asked in chat (the labels the judge reports back as covered). */
export function playbookQuestions(p: Playbook): string[] {
  return p.fields.filter((f) => !isReservedFieldKey(f.key) && !isOrderFormField(f) && f.label.trim()).map((f) => f.label.trim());
}

/** The company's standard for the judge, rendered from the session's agent version playbook. */
export function standardText(p: Playbook & { offers?: unknown }, playKeys: readonly string[]): string {
  const questions = playbookQuestions(p);
  const offers = activeOffers(offersOf(p)).map((o) => `- ${OFFER_TEXT[o.type](o)}`);
  const closes = [
    p.outcomes.orderForm ? "a quote followed by the company's order form, which the buyer signs and pays" : null,
    p.outcomes.meeting ? "a meeting with the company's sales team" : null,
  ].filter(Boolean);
  const role = callRoleOf(p);
  const plays = playKeys.filter((k): k is PlayKey => (PLAY_KEYS as readonly string[]).includes(k)).map((key) => {
    const { card } = effectivePlay(p, key);
    const facts = playFacts(p.plays?.[key]);
    return [
      `#### ${DEFAULT_PLAYS[key].title}`,
      `When: ${card.when}`,
      `Do: ${card.do.map((step, i) => `${i + 1}) ${withCallRole(step, role)}`).join(" ")}`,
      ...(facts.length ? [`This company's facts: ${factsText(facts)}`] : []),
    ].join("\n");
  });
  return `### Goal
${p.goal.trim() || "(not set)"}
A deal closes with ${closes.join(", or ") || "the buyer's question answered"}.

### Questions to ask before recommending
${questions.map((q) => `- ${q}`).join("\n") || "- (none listed)"}

### Approved answers to objections
${p.objections.map((o) => `- "${o.objection}" -> ${o.answer}`).join("\n") || "- (none listed)"}

### The method for any objection
- Acknowledge in one short line, without arguing.
- Find the real objection with one question: the first words a buyer uses often stand for something else.
- Answer that one thing, tied to what the buyer said, from approved information only.
- Check it settled the concern, then return to the next step of the sale.
- A discount is never the first answer and never unconditional.

### The plays for this buyer
${plays.join("\n\n") || "(none)"}

### Offers allowed, one at a time, only after the need is clear and when the buyer raises price
${offers.join("\n") || "- (no offers: no discounts)"}
Approved exceptions: ${(p.exceptions ?? []).map((x) => x.text).join("; ") || "none"}.

### Limits
- Offer a meeting when: ${p.offerMeetingWhen.trim() || "(not set)"}
- Hand over to a person when: ${p.handOffWhen.trim() || "(not set)"}
- No price before the need is understood, unless the buyer asks for it.
- Nothing invented: no prices, terms, delivery times or guarantees that were not given.

### Never do
${p.neverDo.filter((n) => n.trim()).map(neverLine).join("\n") || "- (none listed)"}`;
}

/** The persona's hidden sheet for the judge. */
export function personaSheetText(p: PracticePersona): string {
  return [
    `Buyer: ${personaName(p)}, ${p.title} (${p.difficulty}).`,
    `Situation: ${p.who}${p.topic ? ` Enquired about: ${p.topic}.` : ""}`,
    `Attitude: ${p.attitude}`,
    p.concern
      ? `Concern: ${p.concern.surface}. Really behind it: ${p.concern.hidden}. What would settle it: ${p.concern.settles}.`
      : `No objection. ${p.practicalQuestion ?? ""}`.trim(),
  ].join("\n");
}

/** The transcript with the salesperson's messages numbered [S1], [S2], … (the numbers moments point to). */
export function numberedTranscript(lines: readonly PracticeLine[]): { text: string; salesperson: number } {
  let n = 0;
  const out: string[] = [];
  for (const l of lines) {
    if (l.actor === "human") out.push(`[S${++n}] Salesperson: ${l.body}`);
    else if (l.actor === "buyer") out.push(`Buyer: ${l.body}`);
  }
  return { text: out.join("\n"), salesperson: n };
}

/** The judge's user message: the standard, the buyer sheet, the transcript and the language to write in. */
export function judgeInput(args: { playbook: Playbook; persona: PracticePersona; lines: readonly PracticeLine[]; language: string }): string {
  const t = numberedTranscript(args.lines);
  return `<standard company="${args.persona.company}">
${standardText(args.playbook, args.persona.plays)}
</standard>

<buyer_sheet>
${personaSheetText(args.persona)}
</buyer_sheet>

<transcript salesperson_messages="${t.salesperson}">
${t.text}
</transcript>

Write the scorecard in ${languageName(args.language)}. Call ${SCORECARD_TOOL} once.`;
}

export const SCORECARD_LIMITS = { list: MAX_LIST, moments: MAX_MOMENTS } as const;
