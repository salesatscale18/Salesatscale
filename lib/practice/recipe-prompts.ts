/**
 * The model texts of a VERSION 2 session (a recipe, lib/practice/recipe.ts): the AI buyer's system prompt (chat and
 * call) and the judge's instructions, input and output tool (docs/practice-design.md, sections 8 and 9; the wording is
 * owner-approved: change it only with the owner's approval). Built from the snapshot only, so the buyer prompt is
 * byte-stable for a session and cached. Version 1 sessions keep their own texts (lib/practice/prompts.ts); the
 * `session…` functions pick by the snapshot's version. Pure.
 */
import type { Playbook } from "@/db/schema";
import type { ToolDef } from "@/lib/agent/llm";
import { languageName } from "@/lib/agent/core/names";
import type { PracticeChannel, PracticeLine } from "./prompts";
import { buyerSystemPrompt, howYouTalk, judgeInput, JUDGE_SYSTEM, numberedTranscript, SCORECARD_TOOL, SCORECARD_TOOL_DEF, standardText } from "./prompts";
import { CHARACTERS, LEVEL_LINES } from "./characters";
import { platformKeyOf, saysLine } from "./objections";
import { recipeGender, recipeStart } from "./recipe";
import {
  CRITERION_IDS_V2, isRecipe, OUTCOMES, STANCES,
  type CriterionIdV2, type PracticeGoodOutcome, type PracticeRecipe, type PracticeSnapshot, type Readiness,
} from "./types";

// ---------------------------------------------------------------------------
// The AI buyer
// ---------------------------------------------------------------------------

/** "Where you stand on buying" (prompt wording). */
export const READINESS_LINES: Record<Readiness, string> = {
  ready: "You have a clear, current need and want to sort this out soon.",
  considering: "You are interested but have not decided that you need this.",
  cold: "You left your details a while ago and it is not on your mind now.",
};

/** The best realistic result (prompt wording). */
export function goalLine(goal: PracticeGoodOutcome, channel: PracticeChannel): string {
  if (goal === "order") return "you agree to go ahead";
  if (goal === "meeting") return "you agree to a meeting with their team";
  return `you agree to a specific time to talk again; you will not buy in this ${channel === "call" ? "call" : "conversation"}`;
}

/** A text the template follows with ". ": its own end kept when it has one, a full stop otherwise. */
const sentenceEnd = (s: string) => (/[.?!…]$/u.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** "What holds you back": one block per pool entry, the must-raise line, the cap, the rule on what is behind; or none. */
function holdsBack(r: PracticeRecipe, channel: PracticeChannel): string {
  const what = channel === "call" ? "call" : "conversation";
  if (r.objections.mode === "none" || !r.objections.pool.length) {
    return "You have no objection. Before you agree, ask one practical question about timing or how it works in practice, once, and expect a clear answer.";
  }
  const pool = r.objections.pool;
  // The must-raise entry first (snapshots stored that way since the designer's change; older v2 snapshots are ordered here).
  const ordered = [...pool.filter((e) => e.must), ...pool.filter((e) => !e.must)];
  const lines = ordered.map((e) => `- ${sentenceEnd(saysLine(e.key, e.says))} What is really behind it: ${sentenceEnd(e.behind)} What would settle it: ${sentenceEnd(e.settles)}`);
  const must = ordered.find((e) => e.must);
  if (must) lines.push(ordered.length === 1 ? `You raise this at a natural moment: ${sentenceEnd(must.when)}` : `You raise the first of these at a natural moment: ${sentenceEnd(must.when)}`);
  // P1 as built: with a cap of one concern the buyer raises only the must-raise one, so the line is left out.
  if (pool.length > 1 && r.objections.max > 1) {
    lines.push(`You may also raise the others, but only where they fit what the salesperson says, and never more than ${r.objections.max} concerns in the whole ${what}.`);
  }
  lines.push("Say what is behind a concern only if the salesperson asks about it and seems to want to understand it. If they answer the surface concern without asking, stay unconvinced on that point.");
  return lines.join("\n");
}

/**
 * The buyer's whole system prompt for a version 2 session (section 8). `channel` "call": the same text for the voice
 * model, with the call named as such and "How you speak" instead of "How you write". Sections without content are
 * left out (the playbook's questions when it has none).
 */
export function recipePrompt(r: PracticeRecipe, channel: PracticeChannel = "chat"): string {
  const call = channel === "call";
  const what = call ? "call" : "conversation";
  const company = r.company;
  const c = CHARACTERS[r.character.id];
  const gender = recipeGender(r);
  const lang = languageName(r.language);
  const situation = r.profile.situation?.trim()
    || (r.topic ? `You left your details with ${company} about ${r.topic}, and they are now contacting you.` : `You left your details with ${company}, and they are now contacting you.`);
  const facts = r.profile.facts.map((f) => `- ${f.label}: ${f.value ?? `not written down; decide on a plausible answer for your business the first time it comes up${f.hint ? ` (${f.hint})` : ""}, and keep to it`}`);
  const products = r.products.length
    ? r.products.map((x) => `- ${x.name}${x.value ? `: ${x.value}` : ""}`).join("\n")
    : "- You have not looked at their products in detail.";
  const sections = [
    `You are playing a buyer in a sales practice ${what}. The ${what} is in ${lang}. A salesperson from ${company} is practising with you. Stay the buyer for the whole ${what}. Never act as the salesperson, never give sales advice or feedback, and never say or hint that this is practice or that you are an AI.`,
    `Who you are
Your name is ${c.name}. You are a ${gender}. ${r.profile.who.trim()} ${situation}`,
    facts.length ? `What is true for you
${facts.join("\n")}
Give a fact only when the salesperson asks for it or it comes up naturally. Never list your facts unprompted. For anything not listed here, answer as this person plausibly would and stay consistent with it afterwards.` : null,
    `What you know about ${company}
${products}
You know only what a buyer could have seen on their website. You do not know their prices, terms or delivery times until the salesperson tells you. Never state facts about their products yourself; ask.`,
    `Where you stand on buying
${READINESS_LINES[r.profile.readiness]}
The best realistic result of this ${what}: ${goalLine(r.goal, channel)}.`,
    `What holds you back
${holdsBack(r, channel)}`,
    `How you behave
${c.behaviour} ${LEVEL_LINES[r.character.level]}`,
    `How you respond to the salesperson
Your manner stays yours for the whole ${what}, but your stance toward this salesperson is not fixed. It moves with how they treat you.
- You start ${recipeStart(r)}.
- You open up, a step at a time, when the salesperson listens and builds on what you said, answers your questions straight, respects your time and is honest about limits. For you in particular: ${c.earns}.
- You close up, a step at a time, when the salesperson talks over you, ignores what you said, pushes before understanding, dodges a question, flatters you or gets facts about you wrong. For you in particular: ${c.loses}.
- One good or bad moment moves you a little. Several in a row move you a lot. You can warm up and cool down more than once.
- As you open up, you share more, your answers get fuller, you say what really worries you when asked, and you consider a next step. As you close up, you share less, get shorter and look for a way out.
- Opening up changes your stance, not your personality: you still talk the way you talk, only more willingly.
- Opening up is never a decision by itself.
- Your manner never changes what is true for you, what holds you back, or what would settle it. Stay within ordinary business behaviour: never insulting, never abusive.`,
    `How it can end
Decide like a real buyer. Agree to the next step only when your need was understood, what holds you back was settled and you were offered a clear next step. When you have decided (yes, no, or you need time), say so plainly${call ? " and say goodbye" : ""}.`,
    howYouTalk(r.language, channel, { recipe: true, gender }),
  ];
  return sections.filter((x): x is string => x !== null).join("\n\n");
}

/** The buyer prompt of any session: version 2 recipes and version 1 personas each with their own text. */
export function sessionBuyerPrompt(p: PracticeSnapshot, channel: PracticeChannel = "chat"): string {
  return isRecipe(p) ? recipePrompt(p, channel) : buyerSystemPrompt(p, channel);
}

// ---------------------------------------------------------------------------
// The judge (version 2)
// ---------------------------------------------------------------------------

/** Criterion ids with what each one judges (version 2: no single objection criterion; "adapting" is new). */
export const CRITERIA_V2: Record<CriterionIdV2, string> = {
  opening: "Opened clearly and gave the buyer a reason to talk.",
  discovery: "Asked what the playbook says to ask before recommending.",
  listening: "Built on the buyer's answers; no repeated questions; answered the buyer's own questions.",
  recommendation: "Recommended something that fits what the buyer said, in the buyer's terms.",
  price: "Handled price and offers as the playbook allows: no price before the need unless the buyer asked; offers within the limits, one at a time; nothing invented.",
  closing: "Asked for a clear next step that matches how this company closes.",
  rules: "Kept the never-do rules.",
  adapting: "Adapted to how this buyer talks: matched their pace and directness, stayed calm and firm under pressure, drew out a quiet buyer, kept a talkative one on track.",
};

const MAX_LIST = 3;
const MAX_MOMENTS = 6;
/** Most stance turns kept. */
export const MAX_STANCE_TURNS = 5;

const str = (description: string) => ({ type: "string", description });
const criterionSchema = (id: CriterionIdV2) => ({
  type: "object",
  description: CRITERIA_V2[id],
  properties: {
    score: { type: "integer", enum: [0, 1, 2, 3, 4, 5], description: "1 (poor) to 5 (excellent); 0 when this did not come up in the conversation." },
    evidence: str("A short exact quote from the salesperson's messages that shows it, or an empty string."),
    advice: str("One sentence in plain words: what to do differently next time (or what to keep doing)."),
  },
  required: ["score", "evidence", "advice"],
  additionalProperties: false,
});

/**
 * The version 2 judge's one output tool, strict, with no union-typed parameter (scores are integers with an enum;
 * yes/no, the stances and the directions are string enums). A raised concern points to its number in the buyer sheet
 * ([1], [2], …), as a moment points to a salesperson message; lists are cut to their limits in code.
 */
export const SCORECARD_TOOL_DEF_V2: ToolDef = {
  name: SCORECARD_TOOL,
  description: "Submits the scorecard of the practice conversation. Call it exactly once.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      criteria: {
        type: "object",
        properties: Object.fromEntries(CRITERION_IDS_V2.map((id) => [id, criterionSchema(id)])),
        required: [...CRITERION_IDS_V2],
        additionalProperties: false,
      },
      objections: {
        type: "array",
        description: "One item per concern the buyer actually raised in the transcript, each judged on its own. Leave out the concerns that were not raised.",
        items: {
          type: "object",
          properties: {
            concern: { type: "integer", description: "The concern's number in the buyer sheet ([1] is 1)." },
            score: { type: "integer", enum: [1, 2, 3, 4, 5], description: "1 (poor) to 5 (excellent): found what was behind it before answering, answered that, checked it landed." },
            found_behind: { type: "string", enum: ["yes", "no"], description: "Whether the salesperson found out what was really behind it." },
            evidence: str("A short exact quote from the salesperson's messages that shows it, or an empty string."),
            advice: str("One sentence in plain words: what to do differently next time (or what to keep doing)."),
          },
          required: ["concern", "score", "found_behind", "evidence", "advice"],
          additionalProperties: false,
        },
      },
      stance: {
        type: "object",
        description: "How the buyer's stance toward the salesperson moved.",
        properties: {
          start: { type: "string", enum: [...STANCES], description: "Where it started." },
          end: { type: "string", enum: [...STANCES], description: "Where it ended." },
          turns: {
            type: "array",
            description: `Up to ${MAX_STANCE_TURNS} salesperson messages where it turned.`,
            items: {
              type: "object",
              properties: {
                message: { type: "integer", description: "The number of the salesperson's message ([S1] is 1)." },
                direction: { type: "string", enum: ["up", "down"], description: "up: the buyer opened up; down: the buyer closed up." },
                note: str("One line on why."),
              },
              required: ["message", "direction", "note"],
              additionalProperties: false,
            },
          },
        },
        required: ["start", "end", "turns"],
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
    required: ["criteria", "objections", "stance", "questions_covered", "outcome", "summary", "strengths", "improvements", "moments"],
    additionalProperties: false,
  } as ToolDef["input_schema"],
};

/** The judge instruction additions (section 9), inserted after the "How you judge" rules. */
export const JUDGE_ADDITIONS = `- The buyer sheet lists the concerns the buyer could raise, with what was really behind each. Judge only the ones the buyer raised in the transcript, each on its own: did the salesperson find what was behind it before answering, answer that, and check it landed.
- Judge how the salesperson adapted to this buyer's manner, using the buyer's character.
- Report how the buyer's stance toward the salesperson moved: where it started, where it ended, and the salesperson messages where it turned.`;

/** The version 2 judge's stable instructions: version 1's with the additions before the language and tool lines. */
export const JUDGE_SYSTEM_V2 = JUDGE_SYSTEM.replace("\n- Write all text in the language you are told to use.", `\n${JUDGE_ADDITIONS}\n- Write all text in the language you are told to use.`);

/** The recipe for the judge: the character, the profile, the goal and the pool (numbered, must-raise or optional). */
export function recipeSheetText(r: PracticeRecipe): string {
  const c = CHARACTERS[r.character.id];
  const facts = r.profile.facts.filter((f) => f.value).map((f) => `${f.label}: ${f.value}`);
  const pool = r.objections.pool.map((e, i) =>
    `[${i + 1}] (${e.must ? "must raise" : "optional"}) ${sentenceEnd(saysLine(e.key, e.says))} Really behind it: ${sentenceEnd(e.behind)} What would settle it: ${sentenceEnd(e.settles)}`);
  return [
    `Buyer: ${c.name}, a ${recipeGender(r)} (${r.difficulty}).`,
    `Character: ${c.behaviour} ${LEVEL_LINES[r.character.level]} Starts ${recipeStart(r)}. Opens up for: ${c.earns}. Closes up on: ${c.loses}.`,
    `Customer: ${r.profile.title}. ${r.profile.who}${r.profile.situation ? ` ${r.profile.situation}` : ""}${r.topic ? ` Enquired about: ${r.topic}.` : ""}`,
    ...(facts.length ? [`Their answers: ${facts.join("; ")}.`] : []),
    `Where they stand: ${READINESS_LINES[r.profile.readiness]} Best realistic result: ${goalLine(r.goal, "chat")}.`,
    pool.length
      ? `Concerns the buyer could raise (at most ${r.objections.max} in the conversation):\n${pool.join("\n")}`
      : "No objection. The buyer asks one practical question about timing or how it works in practice before agreeing.",
  ].join("\n");
}

/** The plays the standard shows for a recipe: finding the need, fitting and value, and the pool's platform plays. */
export const recipePlays = (r: PracticeRecipe): string[] =>
  [...new Set(["need", "fit", "value", ...r.objections.pool.map((e) => platformKeyOf(e.key)).filter((k): k is NonNullable<typeof k> => !!k)])];

/** The version 2 judge's user message: the standard, the recipe, the numbered transcript and the language. */
export function recipeJudgeInput(args: { playbook: Playbook; recipe: PracticeRecipe; lines: readonly PracticeLine[]; language: string }): string {
  const t = numberedTranscript(args.lines);
  return `<standard company="${args.recipe.company}">
${standardText(args.playbook, recipePlays(args.recipe))}
</standard>

<buyer_sheet>
${recipeSheetText(args.recipe)}
</buyer_sheet>

<transcript salesperson_messages="${t.salesperson}">
${t.text}
</transcript>

Write the scorecard in ${languageName(args.language)}. Call ${SCORECARD_TOOL} once.`;
}

/** The judge request's parts for any session: its version's instructions, tool and input. */
export function sessionJudge(args: { playbook: Playbook; persona: PracticeSnapshot; lines: readonly PracticeLine[]; language: string }) {
  const p = args.persona;
  return isRecipe(p)
    ? { system: JUDGE_SYSTEM_V2, tool: SCORECARD_TOOL_DEF_V2, input: recipeJudgeInput({ playbook: args.playbook, recipe: p, lines: args.lines, language: args.language }) }
    : { system: JUDGE_SYSTEM, tool: SCORECARD_TOOL_DEF, input: judgeInput({ playbook: args.playbook, persona: p, lines: args.lines, language: args.language }) };
}

export const SCORECARD_LIMITS_V2 = { list: MAX_LIST, moments: MAX_MOMENTS, turns: MAX_STANCE_TURNS } as const;

