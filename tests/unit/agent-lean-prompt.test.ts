/**
 * The lean chat prompt (V2, lib/agent/v2/*), pure parts: its size for the default test playbook and a realistic
 * seller (plan target ~11-12K, today ~34K), the seller's playbook knowledge kept as written, nothing duplicated from
 * what moved into the tools, the cards' step "when" table against the default cards, and the result transform's
 * source messages still being today's (a change upstream fails here, not silently in a V2 chat).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { stableSystemPrompt, turnContext } from "@/lib/agent/prompt";
import { DEFAULT_PLAYS } from "@/lib/agent/core/plays";
import { CARD_PLAYS } from "@/lib/voice-guarded/objection-card";
import { stableSystemPromptV2, turnContextV2 } from "@/lib/agent/v2/prompt";
import { CARD_STEP_WHEN } from "@/lib/agent/v2/card-steps";
import { toolDefsV2, v2ResultForModel } from "@/lib/agent/v2/tools";
import { TOOL_DEFS } from "@/lib/agent/tools";
import { NO_DONE } from "@/lib/agent/v2/stage";

const seller = { tradeName: "Acme", currency: "ILS", languages: ["en", "he"] };
const pb: Playbook = defaultPlaybook("Acme", 500);

/** A realistic seller: six fields, four approved answers, two exceptions, never-do rules, play facts and an own card. */
export const REALISTIC: Playbook = {
  ...pb,
  agentName: "Maya",
  goal: "Help restaurants and food shops that asked about cold-room monitoring pick the right sensors, answer their questions from approved information, and send them the order form or book a site visit.",
  tone: "Warm, short and practical. Talk like a technician who knows kitchens, not like a salesperson.",
  outcomes: { orderForm: true, bankTransfer: true, meeting: true },
  questionBudget: 4,
  objectionAttempts: 2,
  callRole: "our installation lead",
  offerMeetingWhen: "The buyer has more than 5 sites, or asks for a site survey before buying.",
  handOffWhen: "The buyer is upset, raises a food-safety incident or a legal issue, is an existing customer with a fault, or insists on a person.",
  neverDo: ["Never promise a delivery date.", "Never name a competitor.", "promise that the sensors prevent food spoilage", "Never quote installation outside Israel."],
  fields: [
    { key: "business_type", label: "Business type", stage: "before_quote", example: "What kind of kitchen is it?" },
    { key: "sites", label: "Number of sites", stage: "before_quote", hint: "Whole number", example: "How many sites do you run?" },
    { key: "fridges", label: "Fridges and freezers per site", stage: "before_quote", example: "How many fridges and freezers are there per site?" },
    { key: "today", label: "How they log temperatures today", stage: "optional", example: "How do you log temperatures today?" },
    { key: "inspector", label: "Inspection pressure", stage: "optional", hint: "Recent health inspection or audit" },
    { key: "decision_maker", label: "Decision maker", stage: "before_order_form" },
  ],
  objections: [
    { objection: "It is too expensive", answer: "One spoiled cold room costs most kitchens more than a year of monitoring." },
    { objection: "We already log by hand", answer: "The sensors log every 5 minutes and keep the records the inspector asks for, without anyone writing them down." },
    { objection: "What if the Wi-Fi goes down?", answer: "The gateway keeps 72 hours of readings and sends them when the connection is back." },
    { objection: "I need to ask my partner", answer: "We can send a one-page summary for your partner with the price and what is included." },
  ],
  exceptions: [
    { id: "EX-1", text: "Free installation for a second site when the buyer orders two sites or more in one order.", approvedAt: "2026-11-20T10:00:00Z", approvedBy: null },
    { id: "EX-2", text: "Payment in 3 instalments for orders above ₪10,000.", approvedAt: "2026-11-21T10:00:00Z", approvedBy: null },
  ],
  plays: {
    need: { facts: [{ text: "Most kitchens have 1 fridge sensor per fridge and 1 gateway per site." }] },
    price_early: { facts: [{ text: "A fridge sensor is from ₪590; the monthly plan is ₪90 per site." }] },
    too_expensive: { facts: [{ text: "A cold room of stock is worth ₪15,000-₪40,000." }, { text: "A first site can start with 3 sensors." }] },
    proof: { facts: [{ text: "220 kitchens in Israel use it; average 2 alerts a month that saved stock." }] },
    no_answer: { facts: [{ text: "Technical questions go to the installation lead." }] },
    asks_for_person: {
      own: {
        when: "The buyer asks to talk to a person.",
        do: ["Say yes and ask what they want to cover.", "Book the call with the booking card."],
        example: "Sure. What would you like to go over with our installation lead?",
        notThis: "Why do you want to talk to someone?",
      },
    },
  },
};

const catalog = [
  { sku: "SNS-200", name: "Sensor", plainName: "fridge sensor", valueLine: "An alert on your phone before food spoils." },
  { sku: "GW-10", name: "Gateway", plainName: "gateway", valueLine: null },
];

describe("V2 stable prompt: size", () => {
  const sizes = {
    oldDefault: stableSystemPrompt(pb, seller).length,
    v2Default: stableSystemPromptV2(pb, seller).length,
    oldRealistic: stableSystemPrompt(REALISTIC, seller, catalog).length,
    v2Realistic: stableSystemPromptV2(REALISTIC, seller).length,
  };
  it("is about a third of today's or less (default test playbook and a realistic seller)", () => {
    console.log(`[agent-lean] stable prompt chars: ${JSON.stringify(sizes)}`);
    expect(sizes.oldDefault).toBeGreaterThan(30_000);
    expect(sizes.v2Default).toBeLessThan(12_000);
    expect(sizes.v2Realistic).toBeLessThan(13_000);
    expect(sizes.v2Realistic).toBeLessThan(sizes.oldRealistic / 2.5);
  });
});

describe("V2 stable prompt: content", () => {
  const text = stableSystemPromptV2(REALISTIC, seller);
  it("keeps the seller's playbook knowledge as written", () => {
    for (const s of [
      REALISTIC.goal, "Tone: Warm, short and practical. Talk like a technician who knows kitchens, not like a salesperson.",
      "Answer in the buyer's language (en or he).", `Offer a meeting when: ${REALISTIC.offerMeetingWhen.replace(/\.$/, "")}.`,
      `Hand off to a person (hand_off_to_human) when: ${REALISTIC.handOffWhen.replace(/\.$/, "")}.`,
      "- Never promise a delivery date.", "- Never: promise that the sensors prevent food spoilage",
      "  - [EX-1] Free installation for a second site", "  - [EX-2] Payment in 3 instalments",
      "- fridges: Fridges and freezers per site (needed for the quote). Example question: \"How many fridges and freezers are there per site?\"",
      "- inspector: Inspection pressure (helps the pitch) - Recent health inspection or audit",
      "- decision_maker: Decision maker (filled in the order form)",
      "- \"What if the Wi-Fi goes down?\" -> The gateway keeps 72 hours of readings",
      // Sale-play and safety-card facts up front; the seller's own safety card as written.
      "This seller's facts: Most kitchens have 1 fridge sensor per fridge and 1 gateway per site.",
      "This seller's facts: A fridge sensor is from ₪590; the monthly plan is ₪90 per site.",
      "This seller's facts: Technical questions go to the installation lead.",
      "This seller's own card: When: The buyer asks to talk to a person.",
      "Example: \"Sure. What would you like to go over with our installation lead?\"",
      "At most 4 of your own questions before you recommend",
      "offer a short call with our installation lead",
    ]) expect(text).toContain(s);
  });

  it("has no default example sentences or 'Not this' quotes, and the objection cards are not up front", () => {
    const own = text.split("This seller's own card:")[1]?.split("\n\n")[0] ?? "";
    const rest = text.replace(own, "");
    expect(rest).not.toMatch(/\nExample: /);
    expect(rest).not.toMatch(/Not this: /);
    expect(text).not.toContain("This seller's facts: A cold room of stock"); // comes with the card
    for (const k of CARD_PLAYS) expect(text).not.toContain(`### ${DEFAULT_PLAYS[k].title}`);
    expect(text).not.toContain("The four moves");
  });

  it("does not repeat what moved into the tools or the stage block", () => {
    for (const moved of ["by about", "around 3", "schedule_follow_up offers another time", "Here it is. Fill in", "1. Open.", "6. After.", "Shall I message you", "Never say \"our sales team will come back to you\""]) {
      expect(text).not.toContain(moved);
    }
  });

  it("the per-turn block carries the current step only", () => {
    const ctx = turnContextV2(REALISTIC, null, { agentMessages: 1, done: NO_DONE });
    expect(ctx).toContain("## Stage now: 2 Understand");
    expect(ctx).not.toContain("3 Recommend");
    expect(ctx).toContain("## Already done\n- Recommendation given: no");
    expect(ctx).toContain("Missing for the quote: not asked yet: Business type, Number of sites, Fridges and freezers per site.");
    // Today's block is a different text (the old path is untouched).
    expect(turnContext(REALISTIC, null, { agentMessages: 1 })).toContain("Still missing for a quote:");
  });
});

describe("V2 cards: when each step fits", () => {
  it("one entry per step of every default card that comes with the save", () => {
    for (const k of CARD_PLAYS) expect(CARD_STEP_WHEN[k]?.length, k).toBe(DEFAULT_PLAYS[k].do.length);
  });
});

describe("V2 tools", () => {
  it("the same tools and schemas, except update_deal_state's done", () => {
    expect(toolDefsV2().map((d) => d.name)).toEqual(TOOL_DEFS.map((d) => d.name));
    for (const d of toolDefsV2()) {
      const old = TOOL_DEFS.find((x) => x.name === d.name)!;
      if (d.name === "update_deal_state") continue;
      expect(d.input_schema).toEqual(old.input_schema);
    }
  });

  it("every message the transform replaces is still today's text (in the source)", () => {
    const src = ["lib/agent/tools.ts", "lib/follow-ups/schedule.ts", "lib/team-calls/service.ts", "lib/team-questions/service.ts", "lib/agent/turn.ts"]
      .map((f) => readFileSync(f, "utf8")).join("\n");
    const transform = readFileSync("lib/agent/v2/tools.ts", "utf8");
    const exact = [...transform.matchAll(/^  "([^"\n]+)": \{/gm)].map((m) => m[1]);
    expect(exact.length).toBeGreaterThan(20);
    for (const m of exact) expect(src.includes(m) || src.includes(m.replace(/\\"/g, "\\\""))).toBe(true);
    for (const prefix of ["Nothing on this. Do not guess.", "The buyer is opted out and will not be contacted again.", "A person from the team will get back to the buyer.", "Scheduled. Confirm the time back", "Booked: the call with", "Not booked: ", "The booking card is now in the chat", "Not scheduled: you only write to buyers within contact hours.", "The buyer did not answer these after two questions."]) {
      expect(src).toContain(prefix);
    }
  });

  it("a result: the message goes, the state stays; opt-out and hand-off need no reply", () => {
    expect(v2ResultForModel("record_opt_out", { ok: true, reply: "Understood.", message: "The buyer is opted out and will not be contacted again. Reply with exactly this text and nothing else: Understood." }))
      .toEqual({ ok: true, opted_out: true, reply_needed: false });
    expect(v2ResultForModel("hand_off_to_human", { ok: true, message: "A person from the team will get back to the buyer. Tell the buyer so in one short sentence; do not continue selling." }))
      .toEqual({ ok: true, handed_off: true, reply_needed: false });
    expect(v2ResultForModel("check_payment", { ok: true, signed: true, payment: "pending", message: "Payment is not confirmed yet. Never say it is paid until the status is paid." }))
      .toEqual({ ok: true, signed: true, payment: "pending", paid: false });
    expect(v2ResultForModel("check_fit", { ok: true, delivery: "not set: if asked, say you'll confirm" })).toEqual({ ok: true, delivery: "not set" });
  });
});
