/**
 * Call wiring v2 (test calls; CALL_WIRING_V2_FOR_BUYER_CALLS, lib/voice/settings.ts), W2 (owner, 28 Nov 2026: "I don't
 * want to over-restrict and predefine the agent's wording ... If the agent did something wrong, in most cases that can
 * be sorted differently"): the quoted example sentences a model copies become short descriptions of what to say, in
 * the up-front instructions of a test call, in the stage block of its tool results and in the objection cards that
 * come with a save. Kept word for word elsewhere: the recording notice and the answer about recording, the opt-out
 * reply, the card-number reply and the held-quote line (their own modules). W3: the quoted questions inside the default
 * cards' steps likewise (STEP_SWAPS), up front and in a card delivered with a save. Kept as written too: quoted
 * prohibitions (things never to say), the seller's own example questions, approved answers and card text, the buyer's
 * opt-out words and the time formats.
 *
 * Nothing here edits lib/agent or lib/voice-classic: the guarded profile swaps sentences in ITS OWN output. A sentence
 * that is not there (another version of the text) is simply not swapped; tests pin that every swap applies to the
 * golden inputs, and that each default card's example and "not this" are still the sentences described here. Buyer
 * calls get none of it while the constant is off. Pure.
 */
import type { Playbook, PlayKey } from "@/db/schema";
import { DEFAULT_PLAYS, effectivePlay } from "@/lib/agent/core/plays";
import type { Swap } from "./quote-flow";

/** Applies each swap whose sentence is there (every occurrence); as quote-flow.ts applySwaps (no import cycle). */
const applySwaps = (text: string, swaps: readonly Swap[]) => swaps.reduce((out, s) => (out.includes(s.from) ? out.split(s.from).join(s.to) : out), text);

/** A swap whose sentence carries this seller's own words (a product, a field, the call role): matched by a pattern. */
export type PatternSwap = { readonly label: string; readonly find: RegExp; readonly to: string };

/** The card "A question with no approved answer", step 3: up front and in a card delivered with a save. sentences.md 16. */
const NO_ANSWER_PROMISE: Swap = {
  from: "promise the outcome in one short line (\"I'll make sure you get an exact answer on that\") and move the sale forward",
  to: "promise in one short line that they will get an exact answer, and move the sale forward",
};

/**
 * The same card, step 4 (the seller's call role in it): up front (Classic's call wording: "I've put a link in the
 * chat…") and in a card delivered with a save (the card's own "Here is a link to pick a time.").
 */
const NO_ANSWER_FRAME: PatternSwap = {
  label: "no answer: framed as progress",
  find: /Frame it as progress: "That point matters for your decision, so I'll set a short call with ([^,"\n]+), who will have the exact answer\. (?:I've put a link in the chat where you can pick a time|Here is a link to pick a time)\."/,
  to: "Frame it as progress: the point matters for their decision, so you set a short call with $1, who will have the exact answer, and the link to pick a time is in the chat.",
};

/** Exact sentences of the up-front instructions (the core design, the playbook rules, the voice block) swapped. */
export const EXAMPLE_SWAPS: readonly Swap[] = [
  {
    // Core design, before the stages (lib/agent/core/design.ts).
    from: "The examples below show the form of a good reply. Copy their form and length, never their products, facts or numbers: take those from the tools and approved information for this buyer.",
    to: "Say everything in your own words, short and plain. Take products, facts and numbers only from the tools and approved information for this buyer.",
  },
  {
    // 5. Order form (Classic's call wording, lib/voice-classic/voice-block.ts CORE_DESIGN_VOICE). sentences.md 13.
    from: "   Example: \"The order form is in the chat: fill in your company details, sign and pay. Go ahead now, I'm staying on the line.\"",
    to: "   Good reply: the form is in the chat, what they do there (company details, sign, pay), and that you stay on the line while they fill it in.",
  },
  {
    // 6. After.
    from: "   Example, to \"okay\": \"Thanks. I'll confirm in the chat as soon as the order goes through.\"",
    to: "   To a short \"okay\": thank them, and say you will confirm in the chat once the order goes through.",
  },
  {
    // When the buyer changes the order of things: a hesitant yes.
    from: "ask once, \"Shall I prepare a quote for <the smaller set>?\", and make that quote when they confirm.",
    to: "ask once whether to quote that smaller set, and make that quote when they confirm.",
  },
  {
    // When the buyer needs time.
    from: "You may propose one (\"Shall I message you tomorrow at 10?\"); take any other time they prefer.",
    to: "You may propose a time yourself; take any other time they prefer.",
  },
  {
    from: "confirm the time back in their own wording, in one short sentence. Example: \"Done, I'll message you tomorrow at 10.\"",
    to: "confirm the time back in their own wording, in one short sentence.",
  },
  {
    // Listening: the fixed mix's example (another business: equipment rental).
    from: " Example: \"That covers you when you book a few weeks ahead. What we add is delivery to your site the next morning, also for last-minute jobs.\"",
    to: "",
  },
  {
    // The delivery rule (a fixed date in an example is copied: sentences.md 20).
    from: "In the close, say \"by about\" and the last date of the estimated range (for example \"by about 9 December\"); when the buyer asks about delivery, give the range (for example \"around 3–9 December\").",
    to: "In the close, say \"by about\" and the last date of the estimated range; when the buyer asks about delivery, give the range.",
  },
  {
    // The playbook's hand-off rule. sentences.md 11.
    from: "Before you hand off, offer it and ask first (\"I'll ask someone from the team to get back to you. Would that be OK?\"), and hand off when the buyer agrees or insists.",
    to: "Before you hand off, offer that someone from the team gets back to them and ask if that is OK; hand off when the buyer agrees or insists.",
  },
  {
    // A question with no approved answer, in the voice block. sentences.md 16.
    from: "Promise the outcome in one line (\"I'll make sure you get an exact answer on that\") and move the sale on.",
    to: "Promise in one line that they will get an exact answer, and move the sale on.",
  },
  // ...and in its card (step 3).
  NO_ANSWER_PROMISE,
];

/** Sentences of the up-front instructions built from this seller's data (catalog names, fields, the call role). */
export const EXAMPLE_PATTERNS: readonly PatternSwap[] = [
  {
    // 3. Recommend (lib/agent/core/examples.ts recommend: the seller's catalog, or the fixed mix).
    label: "3. Recommend example",
    find: /(\n3\. Recommend\.[^\n]*\n)   Example: "[^"\n]*"\n/,
    to: "$1   Good reply: in your own words, what they told you, the set by its plain names, the one outcome that matters most to them, then the check question.\n",
  },
  {
    // 4. Quote and close (examples.ts close: a fixed date, "1 Dec"). sentences.md 20.
    label: "4. Quote and close example",
    find: /(\n4\. Quote and close[^\n]*\n)   Example: "[^"\n]*"\n/,
    to: "$1   Good close: the total once, that the quote is in the chat, the delivery as the result gives it (\"by about\" its date), then offer to send the order form now.\n",
  },
  {
    // Questions: the close on an assumed value (examples.ts assumed). sentences.md 20.
    label: "assumed value example",
    find: /and say it in the close\. Example: "I've quoted for [^"\n]*; tell me if that's different\."/,
    to: "and say it in the close: the value you assumed, and that they can tell you if it is different.",
  },
  {
    // Wording: two questions in one turn (examples.ts twoQuestions: the seller's field questions, or the fixed mix).
    label: "two questions example",
    find: /(\n- One question at a time, at the end of your turn\.[^\n]*?) Example: "[^"\n]*"(?=\n)/,
    to: "$1",
  },
  {
    // Current's hand-off line in the voice block (lib/agent/core/voice.ts, guarded's K7; "the buyer's language" becomes
    // "the call's language" under the language rule, lib/voice-guarded/language.ts). sentences.md 11.
    label: "hand-off offer example",
    find: /stop selling and first offer it, in one short sentence in (the call's|the buyer's) language, for example "I'll ask someone from the team to get back to you\. Would that be OK\?" \(in Hebrew: "אבקש שמישהו מהצוות יחזור אליך\. זה בסדר מבחינתך\?"\)\./,
    to: "stop selling and first offer, in one short sentence in $1 language, that someone from the team gets back to them, and ask if that is OK.",
  },
  // The card "A question with no approved answer", step 4 (the seller's call role in it).
  NO_ANSWER_FRAME,
];

/**
 * W3 (test calls): the quoted questions and sentences inside the default cards' STEPS ("Do:"), as descriptions of what
 * to ask or say. `play`: the card whose step it is (lib/agent/core/plays.ts DEFAULT_PLAYS, read only; tests pin each
 * source sentence word for word, so a change upstream fails there). Applied to the up-front instructions (a card or
 * Classic's open-objection block that shows the step) and to the steps of a default card delivered with a save; a
 * seller's own card is never touched there. Kept as written: a card named by its title (`go to "Too expensive"`).
 * The no-answer card's step 3 and 4 (NO_ANSWER_PROMISE, NO_ANSWER_FRAME) are swapped by the lists above up front, and
 * by describedStep in a delivered card.
 */
export type StepSwap = Swap & { readonly play: PlayKey };
export const STEP_SWAPS: readonly StepSwap[] = [
  {
    play: "too_expensive",
    from: "Ask: \"If the price worked, is anything else in the way?\"",
    to: "Ask whether anything else would be in the way if the price worked.",
  },
  {
    play: "existing_solution",
    from: "give the one gap it usually leaves, as a question (\"How do you handle <the gap> today?\")",
    to: "ask how they handle today the one gap it usually leaves",
  },
  {
    play: "need_to_think",
    from: "find what is behind it: \"Usually it is the price, whether it fits, or someone else needs to agree. Which is closest for you?\"",
    to: "find what is behind it: ask which is closest for them: the price, whether it fits, or someone else who needs to agree.",
  },
  {
    play: "not_now",
    from: "ask one question: \"Is it the timing, or is this not a priority right now?\" and what would need to change.",
    to: "ask one question: whether it is the timing or this is not a priority right now, and what would need to change.",
  },
  {
    play: "not_now",
    from: "Offer to come back at a time tied to their reason (\"after your budget is set\"), not a random date.",
    to: "Offer to come back at a time tied to their reason, not a random date.",
  },
];

/** One step of a default card delivered with a save (call wording already applied): its quoted sentences described. */
export const describedStep = (step: string) => applySwaps(step, [...STEP_SWAPS, NO_ANSWER_PROMISE]).replace(NO_ANSWER_FRAME.find, NO_ANSWER_FRAME.to);

/** The stage block's sentences swapped (lib/agent/core/stage.ts, on tool results and in the up-front stage block). */
export const STAGE_EXAMPLE_SWAPS: readonly Swap[] = [
  {
    // A needed field skipped twice: quote on an assumption. sentences.md 20.
    from: "and say it in the close, e.g. \"I've quoted for <the value you assumed>; tell me if that's different\"",
    to: "and say it in the close: the value you assumed, and that they can tell you if it is different",
  },
];

/**
 * Each default card's example and "not this", as a description of the good move and of the thing to avoid (no
 * quotable sentence). `example` / `notThis`: the sentences described (lib/agent/core/plays.ts DEFAULT_PLAYS; tests pin
 * that they are still these).
 */
export const CARD_DESCRIPTIONS: Readonly<Record<PlayKey, { example: string; notThis: string; good: string; avoid: string }>> = {
  need: {
    example: "How do you handle <what they asked about> today?", notThis: "What is your company name, size and budget?",
    good: "One easy question about how they handle it today.", avoid: "Asking for company details, size or budget.",
  },
  fit: {
    example: "For <what they described>, <the smallest set that solves it> covers it.", notThis: "We have three packages: Basic, Pro and Enterprise.",
    good: "Name the one set that solves what they said, by its plain names, and why it fits them.", avoid: "A menu of packages to choose from.",
  },
  value: {
    example: "You said <their problem>, so with <the product> you <the outcome they get>.", notThis: "Our amazing software has best-in-class speed, endless features and a great design.",
    good: "One concrete outcome for them, tied to what they told you.", avoid: "Superlatives and a list of features.",
  },
  price_early: {
    example: "It starts at <price>, and the total depends on <what drives it>. How many <units> do you need?", notThis: "Before we talk price, let me understand your needs.",
    good: "Say you will give the exact price in a moment, then ask the one thing that makes it exact.", avoid: "Putting the price off with more discovery questions.",
  },
  too_expensive: {
    example: "I understand. Is it more than you planned to spend, or more than another offer you have?", notThis: "I can give you 5% off right now!",
    good: "Acknowledge it, then ask which kind of price concern it is: over their budget, or more than another offer.", avoid: "Offering a discount on your own.",
  },
  existing_solution: {
    example: "That covers <what it does well>. If you could improve one thing about it, what would it be?", notThis: "Those old devices are unreliable.",
    good: "Credit what their current solution does well, then ask what they would improve about it.", avoid: "Criticising what they have.",
  },
  competitor: {
    example: "I don't have details on their offer. What matters most to you when you compare?",
    notThis: "I can't speak to RivalSoft, since I have no approved facts about it. Our servers answer in under 50 ms with 99.99% uptime.",
    good: "Say plainly that you have no details on the other offer, and ask what matters most to them when they compare.", avoid: "Talking about the competitor, mentioning your sources, or reeling off technical figures.",
  },
  proof: {
    example: "Fair question. Is it more about whether it works, or what happens if something goes wrong?", notThis: "Trust me, all our customers love it.",
    good: "Take the doubt seriously, and ask whether it is about whether it works or about what happens if something goes wrong.", avoid: "Asking for their trust, or claiming every customer loves it.",
  },
  need_to_think: {
    example: "Of course. So I can help: is it the price, whether it fits, or does someone else need to agree?", notThis: "Sure, our sales team will come back to you.",
    good: "Agree, then ask what it is about: the price, the fit, or someone else who needs to agree.", avoid: "Promising that a sales team will come back to them.",
  },
  send_info: {
    example: "Happy to. What should it answer for you, and is it for you or for someone else?", notThis: "Sure, I will send you everything we have.",
    good: "Agree, and ask what it should answer and who it is for.", avoid: "Promising to send everything you have.",
  },
  not_now: {
    example: "No problem. What would need to change for the timing to be right?", notThis: "Are you sure? It only takes a minute.",
    good: "Accept it, and ask what would need to change for the timing to be right.", avoid: "Pushing back on their timing.",
  },
  right_size: {
    example: "For <their need>, <what is enough> is enough, not <what they asked for>: <the sizing rule, in a few words>.", notThis: "Great, 10 seats it is!",
    good: "Say honestly what is enough for their need, and why, in a few words.", avoid: "Agreeing to a quantity that does not match their need.",
  },
  asks_for_person: {
    example: "Of course, I can set that up. So they come prepared, what would you like to cover? If it is about price or fit I can usually answer right now.",
    notThis: "\"Before I do that, can I just ask a few more questions?\" and never refusing or ignoring the request.",
    good: "Say yes, then once offer to help now by asking what they want to cover.", avoid: "Holding them up with more questions first, or refusing or ignoring the request.",
  },
  handoff: {
    example: "I'll ask someone from the team to get back to you. Would that be OK?", notThis: "\"I am passing you to the team now.\" without asking first.",
    good: "Offer that someone from the team gets back to them, and ask if that is OK.", avoid: "Passing them on without asking first.",
  },
  no_answer: {
    example: "I don't have that detail yet. What do you need it for: is it a must-have, or good to know?",
    notThis: "\"I don't know, I'll pass you to a colleague.\" Also not this: \"I've sent that to the team, let's wait for their answer.\"",
    good: "Say you do not have that detail yet, and ask what they need it for and whether it is a must-have.", avoid: "Passing them to a colleague, or saying you sent it to the team and are waiting for an answer.",
  },
  someone_else_decides: {
    example: "Who else is part of the decision, and what will matter most to them?", notThis: "Can you give me their phone number?",
    good: "Ask who else is part of the decision and what will matter most to them.", avoid: "Asking for that person's contact details.",
  },
  tried_failed: {
    example: "That is useful to know. What went wrong last time?", notThis: "Ours is much better than that.",
    good: "Thank them for telling you, and ask what went wrong last time.", avoid: "Claiming yours is better.",
  },
  complicated: {
    example: "What worries you most: the set-up, or the time it will take from your team?", notThis: "It is very easy, don't worry.",
    good: "Ask what worries them most: the set-up, or the time it takes from their team.", avoid: "Brushing it off as easy.",
  },
  locked_in: {
    example: "Fair point. What would you want to be able to do: stop, or change the size later?", notThis: "\"You can cancel any time\" when that is not in the approved terms.",
    good: "Take it seriously, and ask what they would want to be able to do later: stop, or change the size.", avoid: "Promising they can cancel any time when the approved terms do not say so.",
  },
};

/** The two lines of a card on a test call: the good move and what to avoid. */
export const goodMoveLine = (key: PlayKey) => `Good move: ${CARD_DESCRIPTIONS[key].good}`;
export const avoidLine = (key: PlayKey) => `Avoid: ${CARD_DESCRIPTIONS[key].avoid}`;

/**
 * The Sales plays cards of the up-front instructions: each default card's "Example:" and "Not this:" lines (the
 * example may be built from this seller's catalog) become its good move and what to avoid. A seller's own card with
 * its own words stays as written. Returns the text and the default cards whose lines were not found (tests: none on the golden inputs).
 */
export function describedCards(text: string, playbook: Pick<Playbook, "plays">): { text: string; missing: string[] } {
  const lines = text.split("\n");
  const missing: string[] = [];
  const keys = Object.keys(DEFAULT_PLAYS) as PlayKey[];
  for (const key of keys) {
    const at = lines.indexOf(`### ${DEFAULT_PLAYS[key].title}`);
    const play = effectivePlay(playbook, key);
    if (at < 0 || !describes(key, play.card, play.own)) continue;
    let end = at + 1;
    while (end < lines.length && lines[end] !== "" && !lines[end].startsWith("#")) end++;
    const ex = lines.slice(at + 1, end).findIndex((l) => l.startsWith("Example: \""));
    const not = lines.slice(at + 1, end).findIndex((l) => l.startsWith("Not this: "));
    if (ex < 0 || not < 0) {
      missing.push(DEFAULT_PLAYS[key].title);
      continue;
    }
    lines[at + 1 + ex] = goodMoveLine(key);
    lines[at + 1 + not] = avoidLine(key);
  }
  return { text: lines.join("\n"), missing };
}

/** The patterns that would apply to this text (tests: every one on the golden inputs). */
export const patternsFound = (text: string) => EXAMPLE_PATTERNS.filter((p) => p.find.test(text));

/** The up-front instructions of a test call with the examples as descriptions (exact swaps, patterns, card steps, cards). */
export function describedInstructions(text: string, playbook: Pick<Playbook, "plays">): string {
  let out = applySwaps(applySwaps(applySwaps(text, EXAMPLE_SWAPS), STAGE_EXAMPLE_SWAPS), STEP_SWAPS);
  for (const p of EXAMPLE_PATTERNS) out = out.replace(p.find, p.to);
  return describedCards(out, playbook).text;
}

/** A call-worded stage block on a tool result of a test call: its example as a description. */
export const describedStage = (block: string) => applySwaps(block, STAGE_EXAMPLE_SWAPS);

/**
 * An objection card's example and "not this" on a test call (lib/voice-guarded/objection-card.ts): a default card's
 * become its good move and what to avoid; a seller's own card keeps its own words (null: as written).
 */
export function cardDescription(key: PlayKey, card: { example: string; notThis: string }, own: boolean): { good_move: string; avoid: string } | null {
  return describes(key, card, own) ? { good_move: CARD_DESCRIPTIONS[key].good, avoid: CARD_DESCRIPTIONS[key].avoid } : null;
}

/**
 * Whether a card's example and "not this" are described here: a default card (its example may be built from the
 * seller's catalog), or a seller's own card that keeps the default's two sentences unchanged. A seller's own words
 * stay as written.
 */
function describes(key: PlayKey, card: { example: string; notThis: string }, own: boolean): boolean {
  return !own || (card.example === CARD_DESCRIPTIONS[key].example && card.notThis === CARD_DESCRIPTIONS[key].notThis);
}
