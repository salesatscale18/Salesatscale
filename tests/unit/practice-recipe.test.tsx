/**
 * Simulation room session recipes (docs/practice-design.md, P1), pure parts, no model call: the characters, the
 * objection catalogue and its keys, the seeded generator, the snapshot for every objection mode, the generic profile
 * and the goal, smart autopilot (weights, difficulty, determinism), coverage, the buyer prompt v2 (snapshots of a
 * sample of recipes: every character, every objection mode, every readiness, chat and call, English and Hebrew), the
 * judge v2 (instructions, input, the strict tool, parsing and the overall score), the start form's choices, "Practise
 * again" and what the views show.
 */
import { describe, expect, it } from "vitest";
import type { Playbook, PracticeSession } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { unionTypedParams } from "@/lib/agent/schema-limits";
import { CHARACTERS, characterLabel, characters, LEVEL_LINES, levelFor, startStance, V1_CHARACTER } from "@/lib/practice/characters";
import {
  ANSWER_MAX, COMPANY_BEHIND_FALLBACK, COMPANY_SETTLES_NO_ANSWER, companyKey, companySettles, promptAnswer, saysLine, matchPlatformSheet, objectionCatalogue, OBJECTION_SHEETS, PLATFORM_OBJECTION_KEYS, platformKeyOf, seededRandom, WHEN_LINES,
} from "@/lib/practice/objections";
import { buildRecipe, genericProfile, goalFor, GENERIC_PROFILE_TITLE, parseRecipeChoice, playbookOutcome, recipeGender, recipeStart, type RecipeChoice } from "@/lib/practice/recipe";
import {
  autopilotDifficulty, characterWeights, historyOf, objectionWeights, optionWeight, pickCharacter, practiceCoverage, toHundred, weightedPick, type HistoryItem,
} from "@/lib/practice/autopilot";
import {
  CRITERIA_V2, JUDGE_ADDITIONS, JUDGE_SYSTEM_V2, recipeJudgeInput, recipePrompt, recipeSheetText, SCORECARD_TOOL_DEF_V2, sessionBuyerPrompt, sessionJudge,
} from "@/lib/practice/recipe-prompts";
import { buyerSystemPrompt, JUDGE_SYSTEM, SCORECARD_TOOL_DEF } from "@/lib/practice/prompts";
import { buildPersona, PERSONA_TEMPLATES } from "@/lib/practice/personas";
import { parseScorecardV2 } from "@/lib/practice/scorecard";
import { againChoice } from "@/lib/practice/service";
import { sessionBuyer } from "@/lib/practice/view";
import { CHARACTER_IDS, CRITERION_IDS_V2, isRecipe, type CharacterId, type PracticeRecipe, type Readiness } from "@/lib/practice/types";
import { scorecardInputV2 } from "../helpers/practice";

const playbook: Playbook = {
  ...defaultPlaybook("Acme", 500),
  fields: [
    { key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number" },
    { key: "today", label: "How they do it today", stage: "optional" },
    { key: "company_id", label: "Company ID", stage: "before_order_form" },
  ],
  objections: [
    { objection: "It is too expensive for a team our size.", answer: "Tie the price to the time it saves." },
    { objection: "We already use a spreadsheet", answer: "Ask what the spreadsheet misses." },
    { objection: "  ", answer: "ignored" },
    { objection: "We already use a spreadsheet!", answer: "A repeat is listed once." },
    { objection: "We are fine as we are", answer: "Ask what would make it better." },
  ],
  opener: { topics: [{ en: "a shared planning board", he: "לוח תכנון משותף" }], defaultTopic: 0 },
  outcomes: { orderForm: true, bankTransfer: false, meeting: true },
};
const catalog = [{ name: "SEAT-M", plainName: "monthly user seat", valueLine: "Everyone sees the same plan on their phone.", description: null, active: true }];
const account = { tradeName: "Acme", tradeNameLocal: { he: "אקמי" } };
const recipe = (choice: RecipeChoice, o: { sessionId?: string; language?: string; history?: HistoryItem[]; pb?: Playbook } = {}) =>
  buildRecipe({ account, playbook: o.pb ?? playbook, catalog, language: o.language ?? "en", sessionId: o.sessionId ?? "11111111-1111-4111-8111-111111111111", choice, history: o.history ?? [] });
const h = (over: Partial<HistoryItem>): HistoryItem => ({ version: 2, character: null, profile: "generic", objections: [], must: null, overall: 70, ...over });

describe("the six characters", () => {
  it("each a whole person with the design's texts, start, voice levers and a temperament line", () => {
    expect(characters().map((c) => [c.id, c.name, c.start, c.voice.pace, c.voice.style])).toEqual([
      ["maya", "Maya", "neutral", "slower", "patient"], ["tom", "Tom", "open", "normal", "patient"], ["daniel", "Daniel", "neutral", "normal", "patient"],
      ["priya", "Priya", "neutral", "normal", "balanced"], ["noa", "Noa", "guarded", "normal", "balanced"], ["omar", "Omar", "guarded", "faster", "quick"],
    ]);
    expect(CHARACTERS.omar.behaviour).toBe("You say what you think plainly, including criticism, without softening it and without hostility. You want the point quickly, you cut in when an explanation runs long, and you have no time for sales talk. You respect a straight answer, including a straight no.");
    expect(CHARACTERS.daniel.earns).toBe("specific answers, and a plain 'I don't know, I will find out'");
    expect(CHARACTERS.maya.temperament).toBe("Polite and reserved. Says little, avoids saying no, agrees to be pleasant.");
    for (const c of characters()) expect(c.behaviour && c.earns && c.loses && c.temperament).toBeTruthy();
    expect(V1_CHARACTER).toEqual({ ready: "maya", price: "daniel", competitor: "priya", partner: "tom", not_now: "noa" });
  });

  it("each a woman or a man (owner, 1 Dec 2026); a new snapshot stores it, an older one falls back to the character's", () => {
    expect(characters().map((c) => [c.id, c.gender])).toEqual([
      ["maya", "woman"], ["tom", "man"], ["daniel", "man"], ["priya", "woman"], ["noa", "woman"], ["omar", "man"],
    ]);
    expect(characterLabel(CHARACTERS.maya)).toBe("Maya, a woman");
    expect(characterLabel(CHARACTERS.omar)).toBe("Omar, a man");
    for (const id of CHARACTER_IDS) expect(recipe({ character: id }).character).toEqual({ id, level: "mild", gender: CHARACTERS[id].gender });
    const r = recipe({ character: "priya" });
    const { gender: _dropped, ...older } = r.character;
    void _dropped;
    expect(recipeGender({ character: older })).toBe("woman");
    // A stored gender wins over the character's (the snapshot is what the session was started with).
    expect(recipeGender({ character: { ...older, gender: "man" } })).toBe("man");
    expect(recipeGender({ character: { ...older, gender: "x" as never } })).toBe("woman");
  });

  it("levels and the starting stance follow the difficulty", () => {
    expect([levelFor("easy"), levelFor("medium"), levelFor("hard")]).toEqual(["mild", "mild", "strong"]);
    expect(LEVEL_LINES.strong).toBe("This is pronounced and steady: it takes consistent, skilful handling over several turns before you ease up at all.");
    expect([startStance("guarded", "easy"), startStance("guarded", "medium"), startStance("guarded", "hard")]).toEqual(["neutral", "guarded", "guarded"]);
    expect([startStance("open", "easy"), startStance("open", "hard"), startStance("neutral", "hard")]).toEqual(["open", "neutral", "guarded"]);
  });
});

describe("the objection catalogue", () => {
  it("the eleven platform sheets, with two or three reasons each, then the playbook's objections (empty and repeated ones out)", () => {
    const cat = objectionCatalogue(playbook);
    expect(PLATFORM_OBJECTION_KEYS).toHaveLength(11);
    expect(cat.slice(0, 11).map((e) => e.key)).toEqual(PLATFORM_OBJECTION_KEYS.map((k) => `play:${k}`));
    for (const k of PLATFORM_OBJECTION_KEYS) expect(OBJECTION_SHEETS[k].behind.length, k).toBeGreaterThanOrEqual(2);
    expect(OBJECTION_SHEETS.too_expensive.settles).toBe("the value is tied to what you said about your situation, or a smaller first step is offered. A discount alone, offered without asking why, does not settle it");
    const company = cat.slice(11);
    expect(company.map((e) => e.says)).toEqual(["It is too expensive for a team our size.", "We already use a spreadsheet", "We are fine as we are"]);
    expect(company.every((e) => e.when === WHEN_LINES.decide && /^pb:[0-9a-f]{16}$/.test(e.key))).toBe(true);
    // settles: what actually settles it, with the company's approved answer as written.
    expect(company.map((e) => e.settles)).toEqual([
      "the salesperson deals with what is behind it and answers along these lines: Tie the price to the time it saves.",
      "the salesperson deals with what is behind it and answers along these lines: Ask what the spreadsheet misses.",
      "the salesperson deals with what is behind it and answers along these lines: Ask what would make it better.",
    ]);
    // behind: from the matching platform sheet, else the fallback.
    expect(company[0].behind).toEqual(OBJECTION_SHEETS.too_expensive.behind);
    expect(company[1].behind).toEqual(OBJECTION_SHEETS.existing_solution.behind);
    expect(company[2].behind).toEqual([COMPANY_BEHIND_FALLBACK]);
    expect(objectionCatalogue(null)).toHaveLength(11);
  });

  it("the approved answer in one line, cut at a sentence end; the says line of each source", () => {
    expect(companySettles("  ")).toBe(COMPANY_SETTLES_NO_ANSWER);
    expect(promptAnswer("First line.\nSecond   line.")).toBe("First line. Second line.");
    const long = `${"A sentence that is long enough. ".repeat(20)}`;
    const cut = promptAnswer(long);
    expect(cut.length).toBeLessThanOrEqual(ANSWER_MAX);
    expect(cut.endsWith("enough.")).toBe(true);
    const words = promptAnswer("word ".repeat(150));
    expect(words.length).toBeLessThanOrEqual(ANSWER_MAX + 1);
    expect(words.endsWith("word…")).toBe(true);
    expect(saysLine("play:too_expensive", "you say the price is too high")).toBe("You say the price is too high");
    expect(saysLine("pb:0000000000000000", "We already use a spreadsheet.")).toBe("You say, in your own words: We already use a spreadsheet");
    expect(saysLine("pb:0000000000000000", "Is it worth it?")).toBe("You say, in your own words: Is it worth it?");
  });

  it("keys: stable for the same text whatever its case, spacing or end; the timing lines", () => {
    expect(companyKey("We already use a spreadsheet")).toBe(companyKey("  we already use a SPREADSHEET. "));
    expect(companyKey("We already use a spreadsheet")).not.toBe(companyKey("We already use a list"));
    expect([platformKeyOf("play:proof"), platformKeyOf("play:nope"), platformKeyOf("pb:abc")]).toEqual(["proof", null, null]);
    const when = Object.fromEntries(objectionCatalogue(null).map((e) => [e.key, e.when]));
    expect([when["play:too_expensive"], when["play:competitor"], when["play:not_now"], when["play:send_info"], when["play:proof"]]).toEqual([
      WHEN_LINES.afterPrice, WHEN_LINES.afterPrice, WHEN_LINES.early, WHEN_LINES.early, WHEN_LINES.decide,
    ]);
    expect([matchPlatformSheet("יקר לנו"), matchPlatformSheet("I need to ask my partner"), matchPlatformSheet("Hmm")]).toEqual(["too_expensive", "someone_else_decides", null]);
  });

  it("the seeded generator is deterministic and spread", () => {
    const a = seededRandom("s1");
    const b = seededRandom("s1");
    const xs = Array.from({ length: 50 }, () => a());
    expect(Array.from({ length: 50 }, () => b())).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(new Set(xs.map((x) => Math.floor(x * 4))).size).toBe(4);
    expect(seededRandom("s2")()).not.toBe(seededRandom("s1")());
  });
});

describe("the snapshot (version 2) for every mode", () => {
  it("autopilot: every catalogue entry in the pool with one reason each, one must-raise, hidden; the cap by difficulty", () => {
    const r = recipe({});
    expect(isRecipe(r)).toBe(true);
    expect(r).toMatchObject({ v: 2, difficulty: "easy", goal: "order", company: "Acme", topic: "a shared planning board", language: "en", hidden: { character: true, objections: true } });
    expect(r.objections.mode).toBe("autopilot");
    expect(r.objections.pool).toHaveLength(14);
    expect(r.objections.pool.filter((e) => e.must)).toHaveLength(1);
    expect(r.objections.max).toBe(1);
    for (const e of r.objections.pool) {
      const sheet = objectionCatalogue(playbook).find((c) => c.key === e.key)!;
      expect(sheet.behind).toContain(e.behind);
    }
    expect(r.character.level).toBe("mild");
    expect(r.products).toEqual([{ name: "monthly user seat", value: "Everyone sees the same plan on their phone." }]);
    // The same session id gives the same recipe; another one may not.
    expect(recipe({})).toEqual(r);
    const many = new Set(Array.from({ length: 30 }, (_, i) => recipe({}, { sessionId: `s-${i}` }).character.id));
    expect(many.size).toBeGreaterThan(3);
  });

  it("focus: one ticked; several: the ticked ones, one must-raise; none; unknown keys dropped (none left: autopilot)", () => {
    const focus = recipe({ character: "omar", difficulty: "hard", objections: { mode: "pick", keys: ["play:not_now"] } });
    expect(focus).toMatchObject({ character: { id: "omar", level: "strong" }, difficulty: "hard", hidden: { character: false, objections: false } });
    expect(focus.objections).toMatchObject({ mode: "focus", max: 1 });
    expect(focus.objections.pool.map((e) => [e.key, e.must, e.when])).toEqual([["play:not_now", true, WHEN_LINES.early]]);
    const companyKeys = objectionCatalogue(playbook).slice(11).map((e) => e.key);
    const several = recipe({ difficulty: "medium", objections: { mode: "pick", keys: ["play:proof", companyKeys[1], "play:nope"] } });
    expect(several.objections.mode).toBe("several");
    expect(several.objections.max).toBe(2);
    // The must-raise entry first, then the others in catalogue order.
    expect([...several.objections.pool.map((e) => e.key)].sort()).toEqual(["play:proof", companyKeys[1]].sort());
    expect(several.objections.pool.map((e) => e.must)).toEqual([true, false]);
    expect(recipe({}).objections.pool[0].must).toBe(true);
    expect(several.hidden).toEqual({ character: true, objections: false });
    const none = recipe({ objections: { mode: "none" }, character: "maya" });
    expect(none.objections).toEqual({ mode: "none", max: 0, pool: [] });
    expect(recipe({ objections: { mode: "pick", keys: ["play:nope"] } }).objections.mode).toBe("autopilot");
    // Surprise me hides a chosen character and chosen objections.
    expect(recipe({ character: "tom", objections: { mode: "pick", keys: ["play:proof"] }, surprise: true }).hidden).toEqual({ character: true, objections: true });
  });

  it("the generic profile and the goal from the playbook's outcomes", () => {
    const r = recipe({});
    expect(r.profile).toEqual({
      id: "generic", title: GENERIC_PROFILE_TITLE, who: "You run a small business that could use what Acme offers. You are the one who decides.", situation: null,
      facts: [{ key: "team_size", label: "Team size", value: null, hint: "Whole number" }, { key: "today", label: "How they do it today", value: null }],
      readiness: "considering", goodOutcome: "order", origin: "generic",
    });
    expect(recipe({}, { language: "he" })).toMatchObject({ company: "אקמי", topic: "לוח תכנון משותף" });
    const outcomes = (o: Partial<Playbook["outcomes"]>) => ({ outcomes: { orderForm: false, bankTransfer: false, meeting: false, ...o } });
    expect([playbookOutcome(outcomes({ orderForm: true })), playbookOutcome(outcomes({ meeting: true })), playbookOutcome(outcomes({}))]).toEqual(["order", "meeting", "follow_up"]);
    expect([goalFor("order", outcomes({ meeting: true })), goalFor("meeting", outcomes({ orderForm: true })), goalFor("follow_up", outcomes({ orderForm: true }))]).toEqual(["meeting", "follow_up", "follow_up"]);
    expect(genericProfile("X", [], outcomes({ meeting: true })).goodOutcome).toBe("meeting");
  });

  it("the start form's choices: anything unknown is Autopilot; ticks replace Autopilot; None wins", () => {
    expect(parseRecipeChoice({})).toEqual({ character: null, profile: null, objections: { mode: "autopilot" }, difficulty: null, surprise: false });
    expect(parseRecipeChoice({ character: "omar", profile: "generic", objections: "auto", objection: ["play:proof", "play:proof", "<script>"], difficulty: "hard", surprise: "on" })).toEqual({
      character: "omar", profile: "generic", objections: { mode: "pick", keys: ["play:proof"] }, difficulty: "hard", surprise: true,
    });
    expect(parseRecipeChoice({ objections: "none", objection: ["play:proof"], character: "ready", difficulty: "extreme" })).toMatchObject({ objections: { mode: "none" }, character: null, difficulty: null });
  });

  it("Practise again: a version 2 session repeats its character, difficulty and chosen objections; a version 1 its buyer as a character", () => {
    const focus = recipe({ character: "omar", difficulty: "hard", objections: { mode: "pick", keys: ["play:not_now"] } });
    expect(againChoice(focus)).toEqual({ character: "omar", difficulty: "hard", objections: { mode: "pick", keys: ["play:not_now"] } });
    expect(againChoice(recipe({ difficulty: "medium" }))).toMatchObject({ difficulty: "medium", objections: { mode: "autopilot" } });
    expect(againChoice(recipe({ objections: { mode: "none" } })).objections).toEqual({ mode: "none" });
    const v1 = buildPersona(PERSONA_TEMPLATES.partner, { account, playbook, catalog, language: "en" });
    expect(againChoice(v1)).toEqual({ character: "tom", difficulty: "medium", objections: { mode: "pick", keys: ["play:someone_else_decides"] } });
    expect(againChoice(buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog, language: "en" })).objections).toEqual({ mode: "none" });
  });
});

describe("smart autopilot", () => {
  it("weights: 3 never practised, 2 under 60, else 1; ×0.3 when used in either of the last two sessions", () => {
    expect([optionWeight({ practised: false, average: null, recent: false }), optionWeight({ practised: true, average: 59, recent: false }), optionWeight({ practised: true, average: 60, recent: false })]).toEqual([3, 2, 1]);
    expect(optionWeight({ practised: true, average: 40, recent: true })).toBeCloseTo(0.6);
    const history = [h({ character: "tom", overall: 50 }), h({ character: "maya", overall: 90 }), h({ character: "omar", overall: 40 }), h({ version: 1, overall: 10 })];
    expect(Object.fromEntries(characterWeights(history).map((w) => [w.value, Math.round(w.weight * 10) / 10]))).toEqual({ maya: 0.3, tom: 0.6, daniel: 3, priya: 3, noa: 3, omar: 2 });
  });

  it("objections: per-objection scores on 0-100, company objections ×1.5, recency from the raised and the must-raise", () => {
    expect([toHundred(1), toHundred(3), toHundred(5)]).toEqual([0, 50, 100]);
    const history = [
      h({ must: "play:proof", objections: [{ key: "play:proof", score: 5 }] }),
      h({ objections: [] }),
      h({ objections: [{ key: "play:not_now", score: 2 }, { key: "pb:aaaaaaaaaaaaaaaa", score: 5 }] }),
    ];
    const w = Object.fromEntries(objectionWeights(["play:proof", "play:not_now", "play:locked_in", "pb:aaaaaaaaaaaaaaaa", "pb:bbbbbbbbbbbbbbbb"], history).map((x) => [x.value, Math.round(x.weight * 100) / 100]));
    expect(w).toEqual({ "play:proof": 0.3, "play:not_now": 2, "play:locked_in": 3, "pb:aaaaaaaaaaaaaaaa": 1.5, "pb:bbbbbbbbbbbbbbbb": 4.5 });
  });

  it("difficulty: easy for the first two sessions (version 1 ones count), then medium, hard at an average of 75 over the last five", () => {
    expect(autopilotDifficulty([])).toBe("easy");
    expect(autopilotDifficulty([h({ version: 1 })])).toBe("easy");
    expect(autopilotDifficulty([h({ version: 1 }), h({})])).toBe("medium");
    expect(autopilotDifficulty(Array.from({ length: 5 }, () => h({ overall: 80 })))).toBe("hard");
    expect(autopilotDifficulty([...Array.from({ length: 4 }, () => h({ overall: 80 })), h({ overall: 50 })])).toBe("medium");
    expect(autopilotDifficulty([...Array.from({ length: 5 }, () => h({ overall: 90 })), h({ overall: 0 })])).toBe("hard");
  });

  it("weighted picks are deterministic by seed and follow the weights", () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 2000; i++) {
      const v = weightedPick([{ value: "a", weight: 3 }, { value: "b", weight: 1 }], seededRandom(`seed-${i}`));
      counts[v] = (counts[v] ?? 0) + 1;
    }
    expect(counts.a / 2000).toBeGreaterThan(0.68);
    expect(counts.a / 2000).toBeLessThan(0.82);
    const history = CHARACTER_IDS.filter((c) => c !== "priya").map((c) => h({ character: c, overall: 95 }));
    // Priya never practised: weight 3 of 3 + 5 × (1 or 0.3).
    const picks = Array.from({ length: 200 }, (_, i) => pickCharacter(history, seededRandom(`x${i}`)));
    expect(picks.filter((p) => p === "priya").length).toBeGreaterThan(80);
    expect(pickCharacter(history, seededRandom("same"))).toBe(pickCharacter(history, seededRandom("same")));
  });

  it("history from session rows: scored only; version 1 rows count without character or objections", () => {
    const v2 = recipe({ character: "noa", objections: { mode: "pick", keys: ["play:proof"] } });
    const v1 = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });
    const card2 = { v: 2, overall: 64, objections: [{ key: "play:proof", score: 4, foundBehind: true, evidence: "", advice: "" }] };
    const rows = [
      { persona: v2, scorecard: card2, status: "scored" }, { persona: v1, scorecard: { overall: 30 }, status: "scored" }, { persona: v2, scorecard: null, status: "open" },
    ] as unknown as Pick<PracticeSession, "persona" | "scorecard" | "status">[];
    const history = historyOf(rows);
    expect(history).toEqual([
      { version: 2, character: "noa", profile: "generic", objections: [{ key: "play:proof", score: 4 }], must: "play:proof", overall: 64 },
      { version: 1, character: null, profile: null, objections: [], must: null, overall: 30 },
    ]);
    const cover = practiceCoverage(history, ["play:proof", "play:not_now"]);
    expect(cover.sessions).toBe(2);
    expect(cover.average).toBe(47);
    expect(cover.characters.find((c) => c.id === "noa")).toEqual({ id: "noa", sessions: 1, average: 64 });
    expect(cover.characters.find((c) => c.id === "daniel")).toEqual({ id: "daniel", sessions: 0, average: null });
    expect(cover.objections).toEqual([{ key: "play:proof", times: 1, average: 75 }, { key: "play:not_now", times: 0, average: null }]);
  });
});

/** A recipe with a given character, readiness, objection mode and language: the sample the prompt snapshots cover. */
const sample = (c: CharacterId, readiness: Readiness, objections: RecipeChoice["objections"], language = "en", difficulty: "easy" | "medium" | "hard" = "medium"): PracticeRecipe => {
  const r = recipe({ character: c, objections, difficulty }, { language, sessionId: `${c}-${readiness}-${language}` });
  return { ...r, profile: { ...r.profile, readiness } };
};
const companyKeys = objectionCatalogue(playbook).slice(11).map((e) => e.key);
/** The same recipe with its company objection as the must-raise entry (first), whatever the seed picked. */
const companyMust = (r: PracticeRecipe): PracticeRecipe => {
  const pool = r.objections.pool.map((e) => ({ ...e, must: e.key.startsWith("pb:") }));
  return { ...r, objections: { ...r.objections, pool: [...pool.filter((e) => e.must), ...pool.filter((e) => !e.must)] } };
};
const SAMPLES: [string, PracticeRecipe][] = [
  ["maya considering focus en", sample("maya", "considering", { mode: "pick", keys: ["play:too_expensive"] })],
  ["tom ready none en", sample("tom", "ready", { mode: "none" }, "en", "easy")],
  ["daniel cold several en", sample("daniel", "cold", { mode: "pick", keys: ["play:proof", companyKeys[0], "play:locked_in"] }, "en", "hard")],
  ["priya considering autopilot en", sample("priya", "considering", { mode: "autopilot" })],
  ["noa cold focus he", sample("noa", "cold", { mode: "pick", keys: ["play:not_now"] }, "he", "hard")],
  ["omar ready several he", sample("omar", "ready", { mode: "pick", keys: [companyKeys[1], "play:competitor"] }, "he")],
  ["tom considering company-must en", companyMust(sample("tom", "considering", { mode: "pick", keys: [companyKeys[1], "play:need_to_think"] }))],
];

describe("the buyer prompt (version 2)", () => {
  it("snapshots of a sample of recipes, chat and call", () => {
    for (const [name, r] of SAMPLES) {
      expect(recipePrompt(r, "chat")).toMatchSnapshot(`${name} chat`);
      expect(recipePrompt(r, "call")).toMatchSnapshot(`${name} call`);
    }
  });

  it("the template's sections in order; the fixed-language lines exactly as before; built from the snapshot only", () => {
    const r = SAMPLES[0][1];
    const chat = recipePrompt(r);
    const heads = ["Who you are", "What is true for you", "What you know about Acme", "Where you stand on buying", "What holds you back", "How you behave", "How you respond to the salesperson", "How it can end", "How you write"];
    const at = heads.map((x) => chat.indexOf(`\n\n${x}\n`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(chat.startsWith("You are playing a buyer in a sales practice conversation. The conversation is in English. A salesperson from Acme is practising with you. Stay the buyer for the whole conversation.")).toBe(true);
    expect(chat).toContain("\nWho you are\nYour name is Maya. You are a woman. You run a small business that could use what Acme offers. You are the one who decides. You left your details with Acme about a shared planning board, and they are now contacting you.\n");
    expect(chat).toContain("- Write only in English, for the whole conversation. If the salesperson writes in another language, answer in English and say you would rather continue in English.");
    expect(chat).toContain("- Team size: not written down; decide on a plausible answer for your business the first time it comes up (Whole number), and keep to it");
    expect(chat).toContain("\nWhere you stand on buying\nYou are interested but have not decided that you need this.\nThe best realistic result of this conversation: you agree to go ahead.\n");
    expect(chat).toContain("- You say the price is too high. What is really behind it: ");
    expect(chat).toContain("You raise this at a natural moment: once a price or a recommendation has been mentioned.");
    expect(chat).not.toContain('You raise "');
    expect(chat).not.toContain("You may also raise the others");
    expect(chat).toContain(`\nHow you behave\n${CHARACTERS.maya.behaviour} ${LEVEL_LINES.mild}\n`);
    expect(chat).toContain("- You start neutral.\n");
    expect(chat).toContain(`For you in particular: ${CHARACTERS.maya.earns}.`);
    expect(chat).toContain("When you have decided (yes, no, or you need time), say so plainly.\n\nHow you write");
    // Version 2's channel lines defer to the character and keep facts and concerns back; version 1's stay as they were.
    expect(chat).toContain('- Short, like a busy person in a chat: one to three sentences, unless "How you behave" above says you talk more. Plain text only.');
    expect(chat).toContain("- Do not make it easy: do not volunteer your facts or your concerns, do not summarise, do not praise the salesperson.");
    const call = recipePrompt(r, "call");
    expect(call.startsWith("You are playing a buyer in a sales practice call. The call is in English.")).toBe(true);
    expect(call).toContain("- Speak only in English, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in English that you did not catch it and ask them to repeat.");
    expect(call).toContain("say so plainly and say goodbye.\n\nHow you speak");
    expect(call).toContain('- You are on a phone call. Short, natural spoken turns: one or two sentences, then let the salesperson talk, unless "How you behave" above says you talk more.');
    expect(call).toContain("- Do not make it easy: do not volunteer your facts or your concerns, do not summarise, do not praise the salesperson.");
    const v1 = buyerSystemPrompt(buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" }), "call");
    expect(v1).toContain("- You are on a phone call. Short, natural spoken turns: one or two sentences, then let the salesperson talk.\n");
    expect(v1).toContain("- Do not make it easy: do not volunteer information, do not summarise");
    expect(call).not.toContain("Write only in");
    for (const p of [chat, call]) expect(p).not.toMatch(/follow them|\{|\}/);
    expect(recipePrompt(r)).toBe(chat);
  });

  it("the gender (owner, 1 Dec 2026): 'You are a woman.' / 'You are a man.' after the name; the self-reference bullet only in a language other than English", () => {
    const woman = SAMPLES[0][1];
    const man = SAMPLES[2][1];
    const heWoman = SAMPLES[4][1];
    const heMan = SAMPLES[5][1];
    const enLang = { chat: "- Write only in English, for the whole conversation. If the salesperson writes in another language, answer in English and say you would rather continue in English.\n- Short, like", call: "- Speak only in English, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in English that you did not catch it and ask them to repeat.\n- You are on a phone call." };
    for (const ch of ["chat", "call"] as const) {
      const w = recipePrompt(woman, ch);
      const m = recipePrompt(man, ch);
      expect(w).toContain("\nWho you are\nYour name is Maya. You are a woman. You run a small business");
      expect(m).toContain("\nWho you are\nYour name is Daniel. You are a man. You run a small business");
      // English: the language bullet is followed by the channel's next bullet, no self-reference bullet.
      for (const p of [w, m]) {
        expect(p).toContain(enLang[ch]);
        expect(p).not.toContain("Refer to yourself");
      }
      const hw = recipePrompt(heWoman, ch);
      const hm = recipePrompt(heMan, ch);
      expect(hw).toContain("Your name is Noa. You are a woman. ");
      expect(hm).toContain("Your name is Omar. You are a man. ");
      const heLang = ch === "call"
        ? "- Speak only in Hebrew, for the whole call, whatever language you think you hear. If something sounds like another language or is unclear, treat it as a bad line: say in Hebrew that you did not catch it and ask them to repeat.\n"
        : "- Write only in Hebrew, for the whole conversation. If the salesperson writes in another language, answer in Hebrew and say you would rather continue in Hebrew.\n";
      const next = ch === "call" ? "- You are on a phone call." : "- Short, like";
      expect(hw).toContain(`${ch === "call" ? "How you speak" : "How you write"}\n${heLang}- Refer to yourself in the feminine form.\n${next}`);
      expect(hm).toContain(`${ch === "call" ? "How you speak" : "How you write"}\n${heLang}- Refer to yourself in the masculine form.\n${next}`);
      expect(hw.match(/Refer to yourself/g)).toHaveLength(1);
    }
    // An older version 2 snapshot (no gender stored) gets the character's, the same prompt.
    const { gender: _g, ...older } = heWoman.character;
    void _g;
    expect(recipePrompt({ ...heWoman, character: older }, "call")).toBe(recipePrompt(heWoman, "call"));
    // Version 1 prompts carry neither line.
    for (const language of ["en", "he"]) {
      const v1 = buildPersona(PERSONA_TEMPLATES.ready, { account, playbook, catalog, language });
      for (const ch of ["chat", "call"] as const) expect(buyerSystemPrompt(v1, ch)).not.toMatch(/You are a (woman|man)\.|Refer to yourself/);
    }
  });

  it("several: the cap line; none: the practical question; follow-up goal and Hebrew", () => {
    const several = recipePrompt(SAMPLES[2][1]);
    expect(several).toContain("You may also raise the others, but only where they fit what the salesperson says, and never more than 3 concerns in the whole conversation.");
    expect(several).toContain("- You say, in your own words: It is too expensive for a team our size. What is really behind it: ");
    expect(several).toContain("What would settle it: the salesperson deals with what is behind it and answers along these lines: Tie the price to the time it saves.");
    expect(several).toMatch(/\nWhat holds you back\n- [^\n]+\n- [^\n]+\n- [^\n]+\nYou raise the first of these at a natural moment: /);
    // The must-raise entry is listed first.
    const must = SAMPLES[2][1].objections.pool.find((e) => e.must)!;
    expect(several.split("What holds you back\n- ")[1].startsWith(saysLine(must.key, must.says))).toBe(true);
    expect(several).toContain("Say what is behind a concern only if the salesperson asks about it");
    expect(several).toContain(`${LEVEL_LINES.strong}`);
    expect(several).toContain("You left your details a while ago and it is not on your mind now.");
    expect(several).toContain("- You start guarded.");
    const none = recipePrompt(SAMPLES[1][1]);
    expect(none).toContain("\nWhat holds you back\nYou have no objection. Before you agree, ask one practical question about timing or how it works in practice, once, and expect a clear answer.\n");
    expect(none).not.toContain("What is really behind it");
    expect(none).toContain("You have a clear, current need and want to sort this out soon.");
    const he = recipePrompt(SAMPLES[4][1], "call");
    expect(he).toContain("The call is in Hebrew.");
    expect(he).toContain("A salesperson from אקמי is practising with you.");
    expect(he).toContain("Speak only in Hebrew, for the whole call");
    const follow = recipePrompt({ ...SAMPLES[0][1], goal: "follow_up" }, "call");
    expect(follow).toContain("The best realistic result of this call: you agree to a specific time to talk again; you will not buy in this call.");
    // No playbook questions: the section is left out.
    expect(recipePrompt({ ...SAMPLES[0][1], profile: { ...SAMPLES[0][1].profile, facts: [] } })).not.toContain("What is true for you");
  });

  it("every session's prompt by its version: a version 1 persona keeps its own prompt", () => {
    const v1 = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });
    expect(sessionBuyerPrompt(v1, "call")).toBe(buyerSystemPrompt(v1, "call"));
    expect(sessionBuyerPrompt(SAMPLES[0][1])).toBe(recipePrompt(SAMPLES[0][1]));
  });
});

describe("the judge (version 2)", () => {
  const r = SAMPLES[2][1];
  const lines = [{ actor: "human", body: "Hi, Dana here" }, { actor: "buyer", body: "Yes?" }, { actor: "human", body: "What would you need to see?" }];

  it("the instructions: version 1's with the three additions after the rules; the tool strict, no union-typed parameter", () => {
    expect(JUDGE_SYSTEM_V2).toContain(`- Moments point to the salesperson's numbered messages ([S1], [S2], …) by number.\n${JUDGE_ADDITIONS}\n- Write all text in the language you are told to use.`);
    expect(JUDGE_SYSTEM_V2.replace(`${JUDGE_ADDITIONS}\n`, "")).toBe(JUDGE_SYSTEM);
    expect(SCORECARD_TOOL_DEF_V2).toMatchObject({ name: "submit_scorecard", strict: true });
    expect(unionTypedParams([SCORECARD_TOOL_DEF_V2 as never])).toEqual([]);
    const props = (SCORECARD_TOOL_DEF_V2.input_schema as { properties: Record<string, { properties?: Record<string, unknown>; required?: string[] }> }).properties;
    expect(Object.keys(props.criteria.properties!)).toEqual([...CRITERION_IDS_V2]);
    expect(Object.keys(props)).toEqual(["criteria", "objections", "stance", "questions_covered", "outcome", "summary", "strengths", "improvements", "moments"]);
    expect(CRITERIA_V2.adapting).toBe("Adapted to how this buyer talks: matched their pace and directness, stayed calm and firm under pressure, drew out a quiet buyer, kept a talkative one on track.");
    expect(Object.keys(CRITERIA_V2)).not.toContain("objection");
  });

  it("the input: the standard with the pool's plays, the recipe sheet with numbered concerns, the transcript", () => {
    const input = recipeJudgeInput({ playbook, recipe: r, lines, language: "he" });
    expect(input).toContain('#### "Does it really work?"');
    expect(input).toContain('#### "I don\'t want to be locked in"');
    expect(input).not.toContain('#### "Not now"');
    const sheet = recipeSheetText(r);
    // The gender next to the name (owner, 1 Dec 2026), so the advice uses the right pronoun.
    expect(sheet.split("\n")[0]).toBe("Buyer: Daniel, a man (hard).");
    expect(recipeSheetText(SAMPLES[0][1]).split("\n")[0]).toBe("Buyer: Maya, a woman (medium).");
    expect(sheet).toContain(`Character: ${CHARACTERS.daniel.behaviour} ${LEVEL_LINES.strong} Starts ${recipeStart(r)}.`);
    expect(sheet).toContain("Customer: A small business, the owner decides.");
    expect(sheet).toMatch(/\[1\] \((must raise|optional)\) You doubt it really works\. Really behind it: /);
    expect(sheet).toContain("Concerns the buyer could raise (at most 3 in the conversation):");
    // The judge sees the same company line as the buyer: its own words and the approved answer.
    expect(sheet).toContain("You say, in your own words: It is too expensive for a team our size. Really behind it: ");
    expect(sheet).toContain("What would settle it: the salesperson deals with what is behind it and answers along these lines: Tie the price to the time it saves.");
    expect(input).toContain('<transcript salesperson_messages="2">');
    expect(input).toContain("Write the scorecard in Hebrew.");
    expect(recipeSheetText(SAMPLES[1][1])).toContain("No objection.");
    // Each session's own judge: a version 1 persona keeps the version 1 instructions and tool.
    const v1 = buildPersona(PERSONA_TEMPLATES.price, { account, playbook, catalog, language: "en" });
    expect(sessionJudge({ playbook, persona: v1, lines, language: "en" })).toMatchObject({ system: JUDGE_SYSTEM, tool: SCORECARD_TOOL_DEF });
    expect(sessionJudge({ playbook, persona: r, lines, language: "en" })).toMatchObject({ system: JUDGE_SYSTEM_V2, tool: SCORECARD_TOOL_DEF_V2 });
  });

  it("parsing: items mapped to the pool's keys, the objection mean and the overall in code; anything invalid refused", () => {
    const ctx = { salespersonMessages: 2, questions: ["Team size"], pool: r.objections.pool };
    const ok = parseScorecardV2(scorecardInputV2({}, { price: 2 }), ctx);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.v).toBe(2);
    expect(ok.value.objections).toEqual([
      { key: r.objections.pool[0].key, score: 2, foundBehind: false, evidence: "", advice: "Ask what is behind it." },
      { key: r.objections.pool[1].key, score: 5, foundBehind: true, evidence: "What would you need to see?", advice: "Keep asking." },
    ]);
    expect(ok.value.objectionScore).toBe(3.5);
    // Criteria 4,4,4,4,2,4,4,4 (adapting 4) and the objection mean 3.5: mean 3.72 → 68.
    expect(ok.value.overall).toBe(68);
    expect(ok.value.stance).toEqual({ start: "guarded", end: "open", turns: [{ message: 2, direction: "up", note: "Asked what they need." }] });
    expect(ok.value.criteria.map((c) => c.id)).toEqual([...CRITERION_IDS_V2]);
    // No concern raised: no objection mean; the overall from the criteria only.
    const none = parseScorecardV2(scorecardInputV2({ objections: [] }), ctx);
    expect(none.ok && [none.value.objectionScore, none.value.overall]).toEqual([null, 75]);
    // A concern judged twice keeps its first item; turns are cut to five.
    const twice = parseScorecardV2(scorecardInputV2({ objections: [{ concern: 1, score: 3, found_behind: "no", evidence: "", advice: "a" }, { concern: 1, score: 5, found_behind: "yes", evidence: "", advice: "b" }] }), ctx);
    expect(twice.ok && twice.value.objections.map((o) => o.score)).toEqual([3]);
    const turns = Array.from({ length: 7 }, () => ({ message: 1, direction: "down", note: "x" }));
    const cut = parseScorecardV2(scorecardInputV2({ stance: { start: "neutral", end: "guarded", turns } }), ctx);
    expect(cut.ok && cut.value.stance.turns).toHaveLength(5);
    const bad = (over: Record<string, unknown>, scores: Record<string, number> = {}) => parseScorecardV2(scorecardInputV2(over, scores), ctx).ok;
    expect(bad({ objections: [{ concern: 9, score: 3, found_behind: "yes", evidence: "", advice: "" }] })).toBe(false);
    expect(bad({ objections: [{ concern: 1, score: 0, found_behind: "yes", evidence: "", advice: "" }] })).toBe(false);
    expect(bad({ objections: [{ concern: 1, score: 3, found_behind: "maybe", evidence: "", advice: "" }] })).toBe(false);
    expect(bad({ stance: { start: "warm", end: "open", turns: [] } })).toBe(false);
    expect(bad({ stance: { start: "open", end: "open", turns: [{ message: 5, direction: "up", note: "x" }] } })).toBe(false);
    expect(bad({ stance: { start: "open", end: "open", turns: [{ message: 1, direction: "sideways", note: "x" }] } })).toBe(false);
    expect(bad({}, { adapting: 7 })).toBe(false);
    expect(bad({ outcome: "maybe" })).toBe(false);
    expect(bad({ moments: [{ message: 3, kind: "good", note: "x" }] })).toBe(false);
    const withOld = scorecardInputV2();
    (withOld.criteria as Record<string, unknown>).objection = { score: 3, evidence: "", advice: "" };
    expect(parseScorecardV2(withOld, ctx).ok).toBe(false);
  });
});

describe("what the views show of a session's buyer", () => {
  it("hidden while open (name and neutral face only), revealed on the scorecard; chosen parts shown; version 1 as before", () => {
    const auto = recipe({});
    const open = sessionBuyer(auto, auto.character.id);
    expect(open).toMatchObject({ version: 2, name: CHARACTERS[auto.character.id].name, type: "", neutral: true, level: null, objections: null, profile: GENERIC_PROFILE_TITLE });
    const revealed = sessionBuyer(auto, auto.character.id, { revealed: true });
    expect(revealed).toMatchObject({ type: CHARACTERS[auto.character.id].temperament, neutral: false, level: "mild" });
    expect(revealed.objections).toHaveLength(14);
    const chosen = sessionBuyer(SAMPLES[0][1], "maya");
    expect(chosen).toMatchObject({ type: CHARACTERS.maya.temperament, neutral: false, start: "neutral" });
    expect(chosen.objections!.map((o) => [o.key, o.play, o.must])).toEqual([["play:too_expensive", "too_expensive", true]]);
    expect(sessionBuyer(SAMPLES[1][1], "tom").objections).toEqual([]);
    const v1 = buildPersona(PERSONA_TEMPLATES.not_now, { account, playbook, catalog, language: "en" });
    expect(sessionBuyer(v1, "not_now")).toMatchObject({ version: 1, personaId: "noa", name: "Noa", type: "Short answers, not now", neutral: false, objections: null });
  });
});
