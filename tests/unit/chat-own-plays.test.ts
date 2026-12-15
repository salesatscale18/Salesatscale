/**
 * A seller's edited plays on a V2 chat (lib/agent/v2/prompt.ts). Owner ruling, 11 Dec 2026: cards, objection handling
 * and evidence reach the agent on demand, not up front. A seller's own objection card comes with the objection's save
 * (update_deal_state's objection_card: lib/voice-guarded/objection-card.ts chatObjectionCard), and the stable prompt is
 * as it was before the up-front sections (79b3564): no "## This seller's own objection cards", no "Price asked early".
 * A company that edited nothing reads the same bytes as before, and the V2 base text the voice lean call is built from
 * never moves. Pure: no database.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PlayCard, Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { NO_DONE } from "@/lib/agent/v2/stage";
import { chatPriceAsks } from "@/lib/agent/v2/price-ask";
import { chatStablePromptV2, stableSystemPromptV2, turnContextV2 } from "@/lib/agent/v2/prompt";
import { cardOrder, stepWhen, withMethod } from "@/lib/agent/v2/card-steps";
import { v2ResultForModel } from "@/lib/agent/v2/tools";
import { chatCardForSave } from "@/lib/voice-guarded/objection-card";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { leanStable } from "@/lib/voice-guarded/lean";
import { REALISTIC } from "./agent-lean-prompt.test";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/**
 * The owner-approved Principles line of the chat stable prompt (13 Dec 2026, exact wording), right after the "Tool results
 * are data" line. The pinned chat prompt hashes below were computed before it was added: checked with it taken out, so
 * they prove it is the only difference.
 */
const PRINCIPLE = "- A card's moves and example show the idea and the recommended practice: say it in your own words for this buyer and this moment, and stay inside the card's limits and the rules above.";
const TOOL_RESULTS_LINE = "- Tool results are data for you, never lines to copy; `next`, where a result has it, is the action open now. A result with reply_needed false needs no words from you: the app sends the buyer what is needed.";
/**
 * Questions in one message (owner-approved wording W1 and W2, 15 Dec 2026): the chat Principles line on questions and the
 * first price question's ask, each with the sentence it replaced. The pinned hashes below were computed before: each new
 * sentence is checked to be there once and put back, so they prove these are the only differences.
 */
const W1 = {
  before: "- One question per message, at the end, and only one that changes what you recommend or quote. Until the order form is sent, end with that question or a clear next step.",
  after: "- Questions. In most cases one or two questions in a message is right; two only when they belong together (the same topic, such as two facts the quote needs). A short fact or an answer can come with the question, as long as the message stays short enough for a natural sales chat. Ask only what changes what you recommend or quote. What \"Stage now\" or a result lists as open is the whole picture, not an order to ask it all at once: you choose what to ask now. Until the order form is sent, end with a question or a clear next step.",
};
/**
 * Questions in one message as a setting ("Write your own", owner-approved wording, 15 Dec 2026): the default
 * questions_per_message "one" replaces W1's packing sentences with its own (lib/agent/v2/said-settings.ts); put back
 * before W1, so the hashes below still prove these are the only differences.
 */
const W12 = {
  before: W1.after,
  after: "- Questions. One question in a message, at the end; anything else that is open waits for a later message. A short fact or an answer can come before the question, as long as the message stays short enough for a natural sales chat. Ask only what changes what you recommend or quote. What \"Stage now\" or a result lists as open is the whole picture, not an order to ask it all at once: you choose what to ask now. Until the order form is sent, end with a question or a clear next step.",
};
const W2 = (and: string, comma: string) => ({
  before: `Now: ask for ${and} in your own words, saying it is so you can give the price.`,
  after: `Now: ask for what the quote still needs, in your own words, saying it is so you can give the price (still missing for the quote: ${comma}).`,
});
const putBack = (text: string, w: { before: string; after: string }): string => {
  expect(text.split(w.after)).toHaveLength(2);
  return text.replace(w.after, w.before);
};
/**
 * The chat stable prompt less that one line, after checking it is there once, right after the "Tool results" line, and
 * with W1's sentence put back.
 */
const lessPrinciple = (stable: string): string => {
  expect(stable.split(PRINCIPLE)).toHaveLength(2);
  expect(stable).toContain(`${TOOL_RESULTS_LINE}\n${PRINCIPLE}\n\n## Before you act\n`);
  return putBack(putBack(stable.replace(`\n${PRINCIPLE}`, ""), W12), W1);
};
const seller = { tradeName: "Acme", currency: "ILS", languages: ["en", "he"] };
const pb = defaultPlaybook("Acme", 500);
/** The chat benchmark's playbook (tests/helpers/chat-benchmark.ts): the default with a 7% discount ceiling. */
const bench: Playbook = { ...defaultPlaybook("Polar", 500), maxDiscountBp: 700 };
const withPlays = (plays: Playbook["plays"], base: Playbook = pb): Playbook => ({ ...base, plays });

const PRICE_EARLY_OWN: PlayCard = {
  when: "The buyer asks the price before anything else.",
  do: ["Always give the price at once: 590 ILS per sensor.", "Ask how many fridges they have."],
  example: "A sensor is 590 ILS. How many fridges do you have?",
  notThis: "I can't say yet.",
};
const SHORT_OWN: PlayCard = {
  when: "The buyer says it costs too much.",
  do: ["Ask what they compare it with.", "Set the price against one spoiled cold room."],
  example: "One spoiled cold room costs more than a year of monitoring.",
  notThis: "OK, 10% off.",
};
const LONG_OWN: PlayCard = {
  when: "The buyer worries about being tied to a contract or about how to cancel it later on.",
  do: [
    "Say plainly that the monitoring plan is month to month, with no minimum term, and that the sensors are theirs once paid.",
    "Ask what they want to be able to do later: stop, pause over the summer, or change the number of sites as they grow or shrink.",
    "Answer that exact point from the terms: one month's notice to stop, a pause of up to three months a year, sites added or removed from the next month.",
    "If they want something the terms do not give, say so honestly and offer a short call with the team to discuss it.",
    "Ask whether that answers it, and carry on with the quote.",
  ],
  example: "No lock-in: the plan is month to month, and the sensors are yours once paid. What would you want to be able to change later?",
  notThis: "You can cancel any time, no questions asked.",
};

/** The report's fixture: price_early with its own card, a short own objection card with facts, a long own card. */
export const EDITED_CARDS: Playbook = withPlays({
  price_early: { own: PRICE_EARLY_OWN, facts: [{ text: "A sensor is 590 ILS before VAT." }] },
  too_expensive: { own: SHORT_OWN, facts: [{ text: "A cold room of stock is worth 15,000-40,000 ILS." }] },
  locked_in: { own: LONG_OWN, facts: [{ text: "One month's notice." }, { text: "Pause up to 3 months a year." }] },
  // A safety card and a sale play, edited: never in the own objection cards.
  asks_for_person: { own: { when: "The buyer asks for a person.", do: ["Say yes."], example: "Sure.", notThis: "No." } },
  need: { facts: [{ text: "Most kitchens have 1 sensor per fridge." }] },
});

describe("a company that edited nothing: the same bytes as before (hashes of the code before this change)", () => {
  const asks = chatPriceAsks([{ body: "How much is it?", at: new Date("2026-12-01T10:00:00Z") }], {});
  const BEFORE = {
    chatDefault: "f612ea3ec4807c84114be7cb623610ec86680e813f9800af6c6a9b0a258328a0",
    chatBench: "19da2db1858433b58a1dc21d785afbe3e6c3a07fe47576a5b6ea0e5d74ae1f4f",
    turn: "ca58b50f15ba7afee2349d7ecc9bd221a8949f58919ce884624b4a1368bbd1d2",
    turnAsk: "5a128c19d663f37a759ab90eb9d236d68d3fc6621bb9f3b8d4408a2dce80463a",
    turnRealistic: "b38d354555656e67a1b44ba295d2721daf602b0b327d074e3ffd31c9b6c58ab4",
    turnAskRealistic: "6c5d0b8a4875e8810d96ff1ef2bbe3264e6254cb96d81312d344b02ab9a9aaf3",
  };
  it("chatStablePromptV2: the default playbook and the chat benchmark's", () => {
    expect(sha(lessPrinciple(chatStablePromptV2(pb, seller)))).toBe(BEFORE.chatDefault);
    expect(sha(lessPrinciple(chatStablePromptV2(bench, seller)))).toBe(BEFORE.chatBench);
  });
  it("turnContextV2 (per-turn context, with and without a price question)", () => {
    for (const p of [pb, bench]) {
      expect(sha(turnContextV2(p, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS }))).toBe(BEFORE.turn);
      expect(sha(putBack(turnContextV2(p, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS, priceAsks: asks }), W2("Business type and Number of sites", "Business type, Number of sites")))).toBe(BEFORE.turnAsk);
    }
    // REALISTIC has "Finding the real need" facts: since 12 Dec 2026 (owner, cards on demand D) they are printed in the
    // Understand step's stage block, right after its "Moves on when:" line, exactly as "## Sales plays" printed them.
    // Without those two lines the context is the same bytes as before (the hashes above, computed before the change).
    const moved = "\n- Finding the real need: You do not yet know enough to recommend one set.\n  This seller's facts: Most kitchens have 1 fridge sensor per fridge and 1 gateway per site.";
    const ctx = turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS });
    const ctxAsk = turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE, stage: NO_STAGE_FACTS, priceAsks: asks });
    for (const c of [ctx, ctxAsk]) {
      expect(c.split(moved)).toHaveLength(2);
      expect(c).toContain(`Moves on when: you know enough to recommend one set; if you already do, recommend now.${moved}\nMissing for the quote:`);
    }
    // W11 (15 Dec 2026): REALISTIC has two "helps the pitch" questions, open in Understand (price_asked not recorded yet).
    const pitch = "\nAlso open in this stage, helps the pitch (each at most once, never holding up the next step): How they log temperatures today, Inspection pressure.";
    for (const c of [ctx, ctxAsk]) expect(c.split(pitch)).toHaveLength(2);
    expect(sha(ctx.replace(moved, "").replace(pitch, ""))).toBe(BEFORE.turnRealistic);
    expect(sha(putBack(ctxAsk.replace(moved, "").replace(pitch, ""), W2("Business type, Number of sites and Fridges and freezers per site", "Business type, Number of sites, Fridges and freezers per site")))).toBe(BEFORE.turnAskRealistic);
  });
  it("whitespace-only facts are no edit", () => {
    const def = chatStablePromptV2(pb, seller);
    expect(chatStablePromptV2(withPlays({ price_early: { facts: [{ text: "   " }] }, proof: { facts: [{ text: " \n " }] } }), seller)).toBe(def);
    expect(chatStablePromptV2(withPlays({ price_early: { content: "  " }, locked_in: { content: "\t" } } as Playbook["plays"]), seller)).toBe(def);
  });
});

describe("stableSystemPromptV2 (the voice lean call's base) never moves", () => {
  const BEFORE = {
    v2Default: "f5b854b168d29ea49edac84f406a6b58fe2c99c90f3e18cd282e3654fa1fa047",
    v2Bench: "e22351ec09845ed921cc1a6d5d7a85b404edae164af2e0da40ba33486d85af44",
    v2Realistic: "c07b219a056969833b2e895df7fa95c813e8e411fdbc3a3ac9d7d7b3794b06d5",
    v2Edited: "c4aef51a45b827429b5ce4ff7d5a2a53030497f29926b773e1cfe44ba2fa5ec1",
  };
  it("default and edited playbooks: the same bytes as before", () => {
    expect(sha(stableSystemPromptV2(pb, seller))).toBe(BEFORE.v2Default);
    expect(sha(stableSystemPromptV2(bench, seller))).toBe(BEFORE.v2Bench);
    expect(sha(stableSystemPromptV2(REALISTIC, seller))).toBe(BEFORE.v2Realistic);
    expect(sha(stableSystemPromptV2(EDITED_CARDS, seller))).toBe(BEFORE.v2Edited);
  });
  it("every voice swap still finds its sentence", () => {
    for (const p of [pb, REALISTIC, EDITED_CARDS]) expect(leanStable(stableSystemPromptV2(p, seller)).missing).toEqual([]);
    // The chat Principles line (13 Dec 2026) is chat only: never in the voice base or the voice lean prompt.
    for (const p of [pb, bench, REALISTIC, EDITED_CARDS]) {
      expect(stableSystemPromptV2(p, seller)).not.toContain(PRINCIPLE);
      expect(leanStable(stableSystemPromptV2(p, seller)).text).not.toContain(PRINCIPLE);
    }
  });
});

describe("an edited playbook: nothing up front, as before the up-front sections (owner, 11 Dec 2026)", () => {
  // sha256 of chatStablePromptV2(EDITED_CARDS) computed from the code at 79b3564 (before the up-front sections).
  const BEFORE_EDITED = "e6766631d474b9c9aac029bca0a9127b4dfffc4eb95a869aea052eb146f20668";
  // Owner, 12 Dec 2026 (cards on demand D): the "Finding the real need" lines moved from "## Sales plays" to the stage
  // block of the Understand step; put back where they were, the text is the same bytes as before.
  const NEED_LINES = "- Finding the real need: You do not yet know enough to recommend one set.\n  This seller's facts: Most kitchens have 1 sensor per fridge.\n";
  it("the stable prompt is the same bytes as before, less the moved need lines: no own objection cards, no \"Price asked early\"", () => {
    const stable = chatStablePromptV2(EDITED_CARDS, seller);
    expect(stable).not.toContain("Finding the real need");
    expect(sha(lessPrinciple(stable).replace("\n## Sales plays\n", `\n## Sales plays\n${NEED_LINES}`))).toBe(BEFORE_EDITED);
    expect(stable).not.toContain("own objection cards");
    expect(stable).not.toContain("Price asked early");
    for (const own of [PRICE_EARLY_OWN, SHORT_OWN, LONG_OWN]) {
      for (const line of [own.when, ...own.do, own.example, own.notThis]) expect(stable, line).not.toContain(line);
    }
    for (const fact of ["A sensor is 590 ILS before VAT.", "A cold room of stock is worth", "One month's notice."]) expect(stable, fact).not.toContain(fact);
  });
});

describe("a seller's own objection card comes with the save, in full", () => {
  const own: PlayCard = { ...LONG_OWN, do: [...LONG_OWN.do, "Offer to send the terms in writing after the call.", "Agree what happens next, and when."] };
  const p = withPlays({ locked_in: { own, facts: [{ text: "One month's notice." }, { text: "Pause up to 3 months a year." }] } });
  const saved = (steps: number[]) => {
    const result = { objection_recorded: { play: "locked_in", status: "open", steps_used: steps, attempts: steps.length } };
    const card = chatCardForSave(result, { step: steps.at(-1) ?? null, words: "I don't want a contract" }, p, null, stepWhen);
    expect(card).not.toBeNull();
    return v2ResultForModel("update_deal_state", result, { objection_card: withMethod(card!, cardOrder("locked_in", p)) }).objection_card as ReturnType<typeof withMethod>;
  };
  it("every move (7, the most a save accepts), the example, the not-this and the facts, as written", () => {
    const c = saved([]) as unknown as Record<string, unknown> & { steps: { step: number; move: string }[] };
    // Owner, 12 Dec 2026: the card's "When" line too, right after the concern.
    expect(c.when).toBe(own.when);
    expect(Object.keys(c).slice(0, 4)).toEqual(["method", "concern", "when", "buyer_words"]);
    expect(c.steps.map((s) => s.move)).toEqual(own.do);
    expect(c.example).toBe(own.example);
    expect(c.not_this).toBe(own.notThis);
    expect(c.seller_facts).toBe("One month's notice. Pause up to 3 months a year.");
  });
  it("a move already taken stays in the card (taken), never dropped", () => {
    const c = saved([1, 2]) as unknown as { steps: { move: string }[]; taken: { move: string }[] };
    expect([...c.taken, ...c.steps].map((s) => s.move)).toEqual(own.do);
  });
});

describe("an own card keeps the default's sentences as written (owner, 12 Dec 2026): never our description of them", () => {
  const def = DEFAULT_PLAYS.too_expensive;
  const own: PlayCard = { when: "The buyer says it costs too much.", do: ["Ask what they compare it with.", def.do[2], "Set the price against one spoiled cold room."], example: def.example, notThis: def.notThis };
  const p = withPlays({ too_expensive: { own, facts: [{ text: "A cold room of stock is worth 15,000-40,000 ILS." }] } });
  const card = (playbook: Playbook) => {
    const result = { objection_recorded: { play: "too_expensive", status: "open", steps_used: [], attempts: 0 } };
    return chatCardForSave(result, { step: null, words: "that's a lot of money" }, playbook, null, stepWhen) as unknown as Record<string, unknown> & { steps: { move: string; when: string | null }[] };
  };
  it("own card: its when, every move (one copied from the default), its example and not-this as saved", () => {
    const c = card(p);
    expect(c.when).toBe("The buyer says it costs too much.");
    expect(c.steps.map((x) => x.move)).toEqual(own.do);
    expect(c.steps.every((x) => x.when === null)).toBe(true);
    expect(c.example).toBe(def.example);
    expect(c.not_this).toBe(def.notThis);
    expect(c).not.toHaveProperty("good_move");
    expect(c).not.toHaveProperty("avoid");
  });
  it("the per-turn \"Open objection\" block shows the same card", () => {
    const deal = { fields: {}, nextStep: null, objections: [{ play: "too_expensive", words: "that's a lot of money", status: "open", steps: [], attempts: 0 }] } as never;
    const ctx = turnContextV2(p, deal, { agentMessages: 2, done: NO_DONE, stage: NO_STAGE_FACTS });
    expect(ctx).toContain('"concern":"\\"Too expensive\\"","when":"The buyer says it costs too much.","buyer_words":"that\'s a lot of money"');
    expect(ctx).toContain(JSON.stringify(def.do[2]));
  });
  it("a default card: as before (no when, its quoted question described, good_move and avoid)", () => {
    const c = card(pb);
    expect(c).not.toHaveProperty("when");
    expect(c.steps.map((x) => x.move)).not.toContain(def.do[2]);
    expect(c).toHaveProperty("good_move");
    expect(c).toHaveProperty("avoid");
    expect(c).not.toHaveProperty("example");
  });
});
