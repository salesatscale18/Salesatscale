/**
 * Simulation room (lib/practice), pure parts: persona building from a playbook, the buyer's and the judge's prompts,
 * the scorecard tool and its validation, the overall score in code, access, the nav item and the request shape.
 * No model is called.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { buildRequestParams } from "@/lib/agent/llm";
import { unionTypedParams } from "@/lib/agent/schema-limits";
import { SELLER_NAV, SideNav, visibleNavItems } from "@/components/sas/nav";
import { activeNavId } from "@/components/sas/side-nav-client";
import { maySeePracticeSession, practiceAccess, practiceRoomOn, seesAllPracticeSessions } from "@/lib/practice/access";
import { isPracticeChannel, PRACTICE_CHANNEL } from "@/lib/practice/channel";
import { buildPersona, PERSONA_TEMPLATES, personaTemplate, personaTemplates } from "@/lib/practice/personas";
import {
  buyerHistory, buyerSystemPrompt, CRITERIA, judgeInput, JUDGE_SYSTEM, numberedTranscript, playbookQuestions, SCORECARD_TOOL, SCORECARD_TOOL_DEF, standardText,
} from "@/lib/practice/prompts";
import { overallScore, parseScorecard } from "@/lib/practice/scorecard";
import { CRITERION_IDS, PRACTICE_PERSONA_IDS } from "@/lib/practice/types";
import { scorecardInput } from "../helpers/practice";

const playbook: Playbook & { offers?: unknown } = {
  ...defaultPlaybook("Acme", 500),
  fields: [
    { key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number", example: "How many people are on the team?" },
    { key: "today", label: "How they do it today", stage: "optional" },
    { key: "company_id", label: "Company ID", stage: "before_order_form" },
    { key: "_asked_team_size", label: "reserved", stage: "optional" },
  ],
  objections: [{ objection: "Too expensive", answer: "Tie the price to the time it saves." }],
  neverDo: ["promise delivery dates", "Never criticise a competitor"],
  opener: { topics: [{ en: "a shared planning board", he: "לוח תכנון משותף" }, { en: "other" }], defaultTopic: 0 },
  offers: [{ type: "smaller_start", on: true }, { type: "general", on: true, percentBp: 500 }, { type: "decide_now", on: false, percentBp: 300 }],
};
const catalog = [
  { name: "SEAT-M", plainName: "monthly user seat", valueLine: "Everyone sees the same plan on their phone.", description: null, active: true, priceMinor: 5900 },
  { name: "SETUP", plainName: null, valueLine: null, description: "Help to get started", active: true, priceMinor: 120000 },
  { name: "OLD", plainName: "retired item", valueLine: null, description: null, active: false, priceMinor: 100 },
];
const account = { tradeName: "Acme", tradeNameLocal: { he: "אקמי" } };

describe("persona templates", () => {
  it("has the five buyers with a title, difficulty, picker line and sheet; only 'ready' has no concern", () => {
    expect(personaTemplates().map((p) => [p.id, p.difficulty])).toEqual([
      ["ready", "easy"], ["price", "medium"], ["competitor", "medium"], ["partner", "medium"], ["not_now", "hard"],
    ]);
    for (const p of personaTemplates()) {
      expect(p.title && p.description && p.who && p.attitude).toBeTruthy();
      expect(p.plays.length).toBeGreaterThan(0);
      if (p.id === "ready") expect([p.concern, !!p.practicalQuestion]).toEqual([null, true]);
      else expect(p.concern && p.concern.hidden && p.concern.settles).toBeTruthy();
    }
    expect(personaTemplate("nope")).toBeNull();
    expect(personaTemplate("price")).toBe(PERSONA_TEMPLATES.price);
    expect(PRACTICE_PERSONA_IDS).toHaveLength(5);
  });

  it("describes behaviour, never a sentence to copy (no quoted lines)", () => {
    for (const p of personaTemplates()) expect(JSON.stringify(p)).not.toMatch(/\\"[A-Z][^"]{8,}\\"/);
  });
});

describe("buildPersona: the seller's own material", () => {
  const persona = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });

  it("the buyer's facts are the playbook's chat questions, with no invented value (the playbook keeps no example answers)", () => {
    expect(persona.facts).toEqual([
      { label: "Team size", value: null, hint: "Whole number" },
      { label: "How they do it today", value: null },
    ]);
  });

  it("the topic is the default opening topic in the session's language; the company name too", () => {
    expect(persona.topic).toBe("a shared planning board");
    expect(persona.company).toBe("Acme");
    const he = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "he" });
    expect([he.topic, he.company]).toEqual(["לוח תכנון משותף", "אקמי"]);
    expect(buildPersona(PERSONA_TEMPLATES.ready, { account, playbook: { ...playbook, opener: undefined }, catalog: null, language: "en" }).topic).toBeNull();
  });

  it("the products: active items, plain names and value sentences, never a price", () => {
    expect(persona.products).toEqual([
      { name: "monthly user seat", value: "Everyone sees the same plan on their phone." },
      { name: "SETUP", value: "Help to get started" },
    ]);
    expect(JSON.stringify(persona)).not.toMatch(/5900|1200|59\b/);
  });

  it("keeps the template's sheet and the plays it exercises", () => {
    expect(persona).toMatchObject({ templateId: "price", difficulty: "medium", plays: ["too_expensive", "value"], language: "en", concern: PERSONA_TEMPLATES.price.concern });
  });
});

describe("the buyer prompt", () => {
  it("has every section, the facts, the products and the concern; never prices", () => {
    const p = buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" }));
    for (const h of ["Who you are", "What is true for you", "What you know about Acme", "How you feel about buying", "Your concern", "How the conversation can end", "How you write"]) expect(p).toContain(h);
    expect(p).toContain("You left your details with Acme about a shared planning board");
    expect(p).toContain("- Team size: not written down; decide on a plausible answer for your business the first time it comes up (Whole number), and keep to it");
    expect(p).toContain("- monthly user seat: Everyone sees the same plan on their phone.");
    expect(p).toContain("What is really behind it: you are not yet sure the value fits your own situation");
    // The fixed language (owner, 30 Nov 2026): at the top and in "How you write"; the buyer never follows a switch.
    expect(p).toContain("Write only in English, for the whole conversation. If the salesperson writes in another language, answer in English and say you would rather continue in English.");
    expect(p.startsWith("You are playing a buyer in a sales practice conversation. The conversation is in English. A salesperson from Acme")).toBe(true);
    expect(p).not.toMatch(/follow them/i);
    const call = buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" }), "call");
    expect(call.startsWith("You are playing a buyer in a sales practice call. The call is in English. A salesperson from Acme")).toBe(true);
    expect(call).toContain("- Speak only in English, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in English that you did not catch it and ask them to repeat.");
    expect(call).not.toMatch(/follow them/i);
    expect(call).not.toContain("Write only in");
    expect(p).toMatch(/never say or hint that this is practice or that you are an AI/);
  });

  it("'ready' has its practical question instead of a concern; Hebrew sessions write in Hebrew", () => {
    const p = buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog: [], language: "he" }));
    expect(p).not.toContain("Your concern");
    expect(p).toContain("Your practical question");
    expect(p).toContain("Write only in Hebrew, for the whole conversation. If the salesperson writes in another language, answer in Hebrew and say you would rather continue in Hebrew.");
    expect(p).toContain("The conversation is in Hebrew.");
    expect(buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog: [], language: "he" }), "call")).toContain("The call is in Hebrew.");
    expect(p).toContain("You have not looked at their products in detail.");
  });

  it("history: the person's lines are the user turns, the buyer's the assistant turns; the buyer never opens", () => {
    expect(buyerHistory([{ actor: "human", body: "Hi" }, { actor: "buyer", body: "Yes?" }, { actor: "system", body: "x" }, { actor: "human", body: "A" }, { actor: "human", body: "B" }])).toEqual([
      { role: "user", content: "Hi" }, { role: "assistant", content: "Yes?" }, { role: "user", content: "A\n\nB" },
    ]);
    expect(buyerHistory([])).toBeNull();
    expect(buyerHistory([{ actor: "buyer", body: "Hello" }])).toBeNull();
    expect(buyerHistory([{ actor: "human", body: "Hi" }, { actor: "buyer", body: "Yes?" }])).toBeNull();
  });

  it("the request: no tools and no empty per-turn system block", () => {
    const params = buildRequestParams({ model: "m", effort: "low", system: ["stable", ""], tools: [], messages: [{ role: "user", content: "Hi" }], maxTokens: 1000 });
    expect(params.system).toEqual([{ type: "text", text: "stable", cache_control: { type: "ephemeral" } }]);
    expect(params.tools).toBeUndefined();
    // Unchanged for a job with a per-turn block.
    expect(buildRequestParams({ model: "m", effort: "low", system: ["a", "b"], tools: [], messages: [{ role: "user", content: "Hi" }] }).system).toHaveLength(2);
  });
});

describe("the judge", () => {
  const persona = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "he" });
  const lines = [{ actor: "human", body: "Hi, Dana here" }, { actor: "buyer", body: "Hi" }, { actor: "system", body: "noise" }, { actor: "human", body: "How big is the team?" }];

  it("the standard: questions, objection answers, the method, the persona's plays, active offers only, never-do rules", () => {
    const s = standardText(playbook, persona.plays);
    expect(s).toContain("- Team size\n- How they do it today\n");
    expect(s).not.toContain("Company ID");
    expect(s).toContain('- "Too expensive" -> Tie the price to the time it saves.');
    expect(s).toContain("Find the real objection");
    expect(s).toContain('#### "Too expensive"');
    expect(s).toContain("up to 5% off without approval");
    expect(s).not.toContain("deciding now");
    expect(s).toContain("- Never: promise delivery dates\n- Never criticise a competitor");
    expect(playbookQuestions(playbook)).toEqual(["Team size", "How they do it today"]);
  });

  it("the input: the hidden sheet, the numbered transcript and the language to write in", () => {
    expect(numberedTranscript(lines)).toEqual({ text: "[S1] Salesperson: Hi, Dana here\nBuyer: Hi\n[S2] Salesperson: How big is the team?", salesperson: 2 });
    const input = judgeInput({ playbook, persona, lines, language: "he" });
    expect(input).toContain("Really behind it: you are not yet sure the value fits");
    expect(input).toContain('<transcript salesperson_messages="2">');
    expect(input).toContain("Write the scorecard in Hebrew.");
    expect(JUDGE_SYSTEM).toContain(SCORECARD_TOOL);
  });

  it("one strict tool with every criterion, no union-typed parameter (the provider allows 16)", () => {
    expect(SCORECARD_TOOL_DEF).toMatchObject({ name: "submit_scorecard", strict: true });
    expect(unionTypedParams([SCORECARD_TOOL_DEF as never])).toEqual([]);
    const props = (SCORECARD_TOOL_DEF.input_schema as { properties: { criteria: { properties: Record<string, unknown>; required: string[] } } }).properties.criteria;
    expect(Object.keys(props.properties)).toEqual([...CRITERION_IDS]);
    expect(props.required).toEqual([...CRITERION_IDS]);
    expect(Object.keys(CRITERIA)).toEqual([...CRITERION_IDS]);
  });
});

describe("scorecard validation and the overall score (in code)", () => {
  const ctx = { salespersonMessages: 2, questions: ["Team size", "How they do it today"] };

  it("overall: the mean of the applicable 1-5 scores mapped to 0-100; null when nothing applied", () => {
    expect(overallScore([{ score: 5 }, { score: 5 }])).toBe(100);
    expect(overallScore([{ score: 1 }, { score: null }])).toBe(0);
    expect(overallScore([{ score: 3 }, { score: 4 }, { score: null }])).toBe(63);
    expect(overallScore([{ score: null }])).toBeNull();
  });

  it("a valid input: 0 means not applicable, lists cut to their limit, covered questions matched to the playbook's", () => {
    const r = parseScorecard(scorecardInput({}, { objection: 0, price: 2 }), ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.criteria.find((c) => c.id === "objection")!.score).toBeNull();
    expect(r.value.overall).toBe(overallScore([4, 4, 4, 4, 2, 4, 4].map((score) => ({ score }))));
    expect(r.value.improvements).toHaveLength(3);
    expect(r.value.questionsCovered).toEqual(["Team size"]);
    expect(r.value.moments).toEqual([{ message: 1, kind: "good", note: "Clear opening." }, { message: 2, kind: "missed", note: "Asked two things at once." }]);
  });

  it("anything invalid is refused", () => {
    const bad = (over: Record<string, unknown>, scores: Partial<Record<string, number>> = {}) => parseScorecard(scorecardInput(over, scores), ctx).ok;
    expect(parseScorecard(null, ctx).ok).toBe(false);
    expect(bad({}, { rules: 6 })).toBe(false);
    expect(bad({}, { rules: 2.5 })).toBe(false);
    expect(bad({ outcome: "maybe" })).toBe(false);
    expect(bad({ summary: "" })).toBe(false);
    expect(bad({ moments: [{ message: 3, kind: "good", note: "x" }] })).toBe(false);
    expect(bad({ moments: [{ message: 1, kind: "great", note: "x" }] })).toBe(false);
    expect(bad({ strengths: "one" })).toBe(false);
    const missing = scorecardInput();
    delete (missing.criteria as Record<string, unknown>).closing;
    expect(parseScorecard(missing, ctx).ok).toBe(false);
    expect(parseScorecard({ ...scorecardInput(), criteria: { ...scorecardInput().criteria, extra: { score: 1, evidence: "", advice: "" } } }, ctx).ok).toBe(false);
  });
});

describe("access and the menu item", () => {
  it("the company's switch decides (everyone when on, nobody when off); own sessions, a super admin all", () => {
    expect(practiceAccess({ practiceRoomOff: false })).toBe("ok");
    for (const a of [{ practiceRoomOff: true }, null, undefined]) expect(practiceAccess(a)).toBe("off");
    expect(practiceRoomOn({ practiceRoomOff: false })).toBe(true);
    const me = { id: "u1", role: "user" };
    expect(maySeePracticeSession(me, { userId: "u1" })).toBe(true);
    expect(maySeePracticeSession(me, { userId: "u2" })).toBe(false);
    expect(maySeePracticeSession(me, { userId: null })).toBe(false);
    expect(maySeePracticeSession({ id: "a", role: "super_admin" }, { userId: "u2" })).toBe(true);
    expect([seesAllPracticeSessions({ role: "super_admin" }), seesAllPracticeSessions({ role: "user" })]).toEqual([true, false]);
  });

  it("the channel", () => {
    expect([isPracticeChannel(PRACTICE_CHANNEL), isPracticeChannel("simulator"), isPracticeChannel("testlab"), isPracticeChannel(null)]).toEqual([true, false, false, false]);
  });

  it("is in its own Training group, listed only when the account has the room on", () => {
    const group = SELLER_NAV.find((g) => g.label === "nav.group.training")!;
    expect(group.items).toEqual([{ id: "practice", label: "nav.practice", icon: "trophy", path: "/practice", feature: "practice" }]);
    expect(visibleNavItems(SELLER_NAV).some((i) => i.id === "practice")).toBe(false);
    expect(visibleNavItems(SELLER_NAV, { features: ["practice"] }).some((i) => i.id === "practice")).toBe(true);
    const off = renderToStaticMarkup(<SideNav mode="seller" basePath="/app/acme" active="" accountName="Acme" user={{ name: "D L", initials: "DL" }} />);
    expect(off).not.toContain('href="/app/acme/practice"');
    expect(off).not.toContain("Training");
    const on = renderToStaticMarkup(<SideNav mode="seller" basePath="/app/acme" active="practice" accountName="Acme" user={{ name: "D L", initials: "DL" }} features={["practice"]} />);
    expect(on).toContain('href="/app/acme/practice" aria-current="page"');
    expect(on).toContain("Simulation room");
    expect(activeNavId(SELLER_NAV.flatMap((g) => g.items), "/app/acme", "/app/acme/practice", "seller")).toBe("practice");
  });
});
