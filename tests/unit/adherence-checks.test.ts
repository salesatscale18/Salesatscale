/**
 * Adherence checks (lib/adherence, WP3): every check over hand-built cases, table-driven where the cases line up:
 * pass, fail, n/a and can't tell, with and without turn records (an older reply or a realtime call line has none: the
 * check degrades to n/a or to an inferred result, never "recorded"), the opening matcher in English and Hebrew, and
 * the summary's counts. Pure: no database, no model.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { TURN_RECORD_V, type TurnRecord, type TurnStep } from "@/lib/trace/types";
import {
  checkCardSteps, checkFiguresSourced, checkHandoffRule, checkLookupBeforeClaim, checkObjectionRecorded, checkOpeningCall, checkOpeningChat,
  checkPlaybookChanged, checkPriceAllowed, checkQuestionBudget, checkStepOrder, pinnedHashes,
} from "@/lib/adherence/checks";
import { judgeOpening, normalise, orderedMatch } from "@/lib/adherence/opening";
import { runAdherence, summarise, verdictOf } from "@/lib/adherence/run";
import { CHECK_IDS, type AdherenceCall, type AdherenceCase, type AdherenceMessage, type CheckResult } from "@/lib/adherence/types";

const QUESTION_EN = "What do you keep cold today?";
const QUESTION_HE = "מה אתם מקררים היום?";
const playbook = (extra: Partial<Playbook> = {}): Playbook => ({
  ...defaultPlaybook("Polar", 700), opener: { question: { en: QUESTION_EN, he: QUESTION_HE } }, ...extra,
});

const STEPS: Record<string, Omit<TurnStep, "pricesAllowed" | "paused" | "missingForQuote">> = {
  open: { id: "open", kind: "open", number: 1, label: "1 Open" },
  understand: { id: "understand", kind: "understand", number: 2, label: "2 Understand" },
  recommend: { id: "recommend", kind: "recommend", number: 3, label: "3 Recommend" },
  quote_close: { id: "quote_close", kind: "quote_close", number: 4, label: "4 Quote and close" },
};
const step = (id: keyof typeof STEPS, pricesAllowed = id === "quote_close"): TurnStep => ({ ...STEPS[id], paused: false, pricesAllowed, missingForQuote: [] });

const record = (over: Partial<TurnRecord> = {}): TurnRecord => ({
  v: TURN_RECORD_V, kind: "reply", channel: "chat",
  governed: { agentVersionId: "v1", versionNumber: 1, versionStatus: "live", playbookHash: "pb-1", promptCode: "chat-v2", build: "dev", stableHash: "s", contextHash: "c", toolsHash: "t" },
  step: null, parts: { opening: null, openObjection: null, cards: [], approvedAnswersInStable: 0, playFactsInStable: 0 },
  objection: null, knowledge: [], guards: [], model: { id: "m", rounds: 1, tokens: null }, ms: null, ...over,
});

type Item = { m: AdherenceMessage; rec?: TurnRecord; calls?: Omit<AdherenceCall, "at">[] };
let n = 0;
const msg = (actor: string, body: string, o: Partial<AdherenceMessage> = {}): AdherenceMessage => ({
  id: `m${++n}`, actor, body, agentVersionId: actor === "agent" ? "v1" : null, voiceSessionId: null, language: "en", ...o,
});
const buyer = (body: string, o: Partial<AdherenceMessage> = {}): Item => ({ m: msg("buyer", body, o) });
const agent = (body: string, o: { rec?: TurnRecord; calls?: Omit<AdherenceCall, "at">[]; m?: Partial<AdherenceMessage> } = {}): Item => ({ m: msg("agent", body, o.m), rec: o.rec, calls: o.calls });
const app = (body: string): Item => ({ m: msg("agent", body, { agentVersionId: null }) });
const call = (name: string, over: Partial<AdherenceCall> = {}): Omit<AdherenceCall, "at"> => ({ name, outcome: "ok", rule: null, input: {}, result: {}, ...over });

function caseOf(items: Item[], over: Partial<AdherenceCase> = {}): AdherenceCase {
  const pb = over.playbook === undefined ? playbook() : over.playbook?.playbook;
  return {
    accountId: "a1", conversationId: "c1", channel: "web", isTest: false, status: "open", language: "en",
    messages: items.map((i) => i.m),
    calls: items.flatMap((i, at) => (i.calls ?? []).map((x) => ({ ...x, at }))),
    fields: {}, objections: [],
    records: new Map(items.filter((i) => i.rec).map((i) => [i.m.id, i.rec!] as const)),
    playbooks: new Map(pb ? [["pb-1", pb] as const] : []),
    playbook: pb ? { playbook: pb, source: "recorded", hash: "pb-1" } : null,
    pinned: null, facts: [], catalogTexts: [], taxRateBp: 1800, voiceSessions: [],
    ...over,
  };
}

const only = (rs: CheckResult[]) => rs.map((r) => ({ status: r.status, basis: r.basis, ...(r.detail?.rule ? { rule: r.detail.rule } : {}), ...(r.detail?.reason ? { reason: r.detail.reason } : {}) }));

// ---------------------------------------------------------------------------

describe("opening matcher (normalise, ordered match, judgeOpening)", () => {
  it("normalises NFKC, case, punctuation, Hebrew niqqud and bidi isolates", () => {
    expect(normalise("  What do YOU keep, cold — today?! ")).toBe("what do you keep cold today");
    expect(normalise("מַה אַתֶּם מְקָרְרִים הַיּוֹם?")).toBe("מה אתם מקררים היום");
    expect(normalise("ﬁne ⁨Acme⁩ don't")).toBe("fine acme dont");
    expect(normalise("צה״ל")).toBe("צהל");
  });

  const en = (lines: string[], language = "en", expected: string | null = QUESTION_EN) => judgeOpening({ expected, language, lines });
  it.each([
    ["the exact question inside the welcome", ["Hi, I'm Maya from Polar. What do you keep cold today?"], "pass", "matched"],
    ["punctuation and case", ["hi! WHAT do you keep cold, today"], "pass", "matched"],
    ["a word added in the middle (>= 80% in order)", ["What do you usually keep cold today?"], "pass", "matched"],
    ["reordered words, still 80% in order", ["Today, what do you keep cold?"], "pass", "matched"],
    ["reordered with a word dropped (50-80%)", ["Today, what do you keep?"], "cant_tell", "partial"],
    ["a paraphrase in the 50-80% band", ["What do you keep in your fridges?"], "cant_tell", "partial"],
    ["another question (< 50%)", ["Hi! How many sites do you run?"], "fail", "missing"],
    ["a cut line, not matched", ["Hi, I'm Maya. What do you…"], "cant_tell", "cut"],
    ["a cut line that already said it", ["What do you keep cold today? And…"], "pass", "matched"],
    ["no line", [], "cant_tell", "no_line"],
  ] as const)("English: %s", (_t, lines, status, reason) => {
    expect(en([...lines])).toMatchObject({ status, reason });
  });

  it.each([
    ["with niqqud and punctuation", ["שלום, כאן מאיה מפולאר. מַה אַתֶּם מְקָרְרִים הַיּוֹם?!"], "pass", "matched"],
    ["reordered", ["היום, מה אתם מקררים?"], "cant_tell", "partial"],
    ["another question", ["כמה סניפים יש לכם?"], "fail", "missing"],
    ["spoken in English: translated", ["What do you keep cold today?"], "cant_tell", "translated"],
  ] as const)("Hebrew: %s", (_t, lines, status, reason) => {
    expect(judgeOpening({ expected: QUESTION_HE, language: "he", lines: [...lines] })).toMatchObject({ status, reason });
  });

  it("can't tell: a call in another language, no question written in it, a question under 3 tokens", () => {
    expect(en(["¿Qué mantienen frío hoy?"], "es")).toMatchObject({ status: "cant_tell", reason: "translated" });
    expect(en(["anything"], "en", null)).toMatchObject({ status: "cant_tell", reason: "no_question_in_language" });
    expect(en(["Which fridges?"], "en", "Which fridges?")).toMatchObject({ status: "cant_tell", reason: "short_question" });
  });

  it("ordered match counts tokens in order only", () => {
    expect(orderedMatch("a b c d", "d c b a").ratio).toBe(0.25);
    expect(orderedMatch("a b c d", "x a b y c d").ratio).toBe(1);
    expect(orderedMatch("a b", "xa b").substring).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("opening_chat", () => {
  const opener = (source: NonNullable<TurnRecord["parts"]["opening"]>["source"], body = `Hi Dana, this is Maya. You asked about sensors. ${QUESTION_EN}`, expected: string | undefined = QUESTION_EN) =>
    agent(body, { rec: record({ kind: "opener", promptCode: "opener", parts: { ...record().parts, opening: { source, expected, language: "en" } } } as Partial<TurnRecord>) });
  it.each([
    ["playbook question recorded and in the body", () => [opener("playbook_question")], { status: "pass", basis: "recorded" }],
    ["playbook question recorded, body without it", () => [opener("playbook_question", "Hi Dana, how can I help?")], { status: "fail", basis: "recorded" }],
    ["general question (no question in this language)", () => [opener("general_question")], { status: "na", basis: "recorded", reason: "no_question_in_language" }],
    ["WhatsApp template", () => [opener("whatsapp_template", "Hi Dana", undefined)], { status: "na", basis: "recorded" }],
    ["continuing", () => [opener("continuing", "Welcome back", undefined)], { status: "na", basis: "recorded" }],
    ["no record, the question in the first message: inferred pass", () => [agent(`Hi. ${QUESTION_EN}`)], { status: "pass", basis: "inferred" }],
    ["no record, no question: can't tell (template or continuation unknown)", () => [agent("Hi, how can I help?")], { status: "cant_tell", basis: "inferred", reason: "not_recorded" }],
    ["no opener at all", () => [buyer("Hello")], { status: "na", basis: "recorded", reason: "no_opener" }],
  ])("%s", (_t, items, want) => {
    expect(only(checkOpeningChat(caseOf(items())))).toEqual([want]);
  });

  it("no record and no question written in the chat's language: n/a, inferred", () => {
    const c = caseOf([agent("שלום")], { language: "he", playbook: { playbook: playbook({ opener: { question: { en: QUESTION_EN } } }), source: "pinned", hash: null } });
    c.messages[0].language = "he";
    expect(only(checkOpeningChat(c))).toEqual([{ status: "na", basis: "inferred", reason: "no_question_in_language" }]);
  });
});

// ---------------------------------------------------------------------------

describe("opening_call", () => {
  const S = { voiceSessionId: "s1" };
  const callRec = (opening: TurnRecord["parts"]["opening"]) => record({ channel: "call", parts: { ...record().parts, opening } } as Partial<TurnRecord>);
  it("recorded fresh call: English pass, a paraphrase can't tell, another question fails; always inferred", () => {
    const run = (line: string) => checkOpeningCall(caseOf([agent(line, { m: S, rec: callRec({ source: "welcome_prompt", expected: QUESTION_EN, language: "en" }) })], { voiceSessions: [{ id: "s1" }] }));
    expect(only(run(`Hi, I'm Maya. ${QUESTION_EN}`))).toEqual([{ status: "pass", basis: "inferred", reason: "matched" }]);
    expect(only(run("Hi, what do you keep in your fridges?"))).toEqual([{ status: "cant_tell", basis: "inferred", reason: "partial" }]);
    expect(only(run("Hi, how many sites?"))).toEqual([{ status: "fail", basis: "inferred", reason: "missing" }]);
    expect(run(QUESTION_EN)[0].detail).toMatchObject({ recorded: true, match: 1 });
  });

  it("Hebrew with niqqud; a translated call (no question in its language) can't tell", () => {
    const he = caseOf([agent("שלום, כאן מאיה. מַה אַתֶּם מְקָרְרִים הַיּוֹם?", { m: { ...S, language: "he" }, rec: callRec({ source: "welcome_prompt", expected: QUESTION_HE, language: "he" }) })], { voiceSessions: [{ id: "s1" }] });
    expect(only(checkOpeningCall(he))).toEqual([{ status: "pass", basis: "inferred", reason: "matched" }]);
    const es = caseOf([agent("Hola, ¿qué guardan en frío hoy?", { m: { ...S, language: "es" }, rec: callRec({ source: "welcome_prompt", language: "es" }) })], { voiceSessions: [{ id: "s1" }] });
    expect(only(checkOpeningCall(es))).toEqual([{ status: "cant_tell", basis: "inferred", reason: "translated" }]);
  });

  it("only lines before the buyer's second line count; a cut line can't tell", () => {
    const c = caseOf([
      agent("Hi, I'm Maya. What do…", { m: S, rec: callRec({ source: "welcome_prompt", expected: QUESTION_EN, language: "en" }) }),
      buyer("Hello?", { voiceSessionId: "s1" }), agent("Sorry. Any questions?", { m: S }), buyer("No", { voiceSessionId: "s1" }), agent(QUESTION_EN, { m: S }),
    ], { voiceSessions: [{ id: "s1" }] });
    expect(only(checkOpeningCall(c))).toEqual([{ status: "cant_tell", basis: "inferred", reason: "cut" }]);
  });

  it("continuing call: n/a (recorded, or inferred from an earlier chat when not recorded)", () => {
    expect(only(checkOpeningCall(caseOf([agent("Picking up", { m: S, rec: callRec({ source: "continuing", language: "en" }) })], { voiceSessions: [{ id: "s1" }] }))))
      .toEqual([{ status: "na", basis: "recorded" }]);
    expect(only(checkOpeningCall(caseOf([agent("Hi"), buyer("hi"), agent("Picking up", { m: S })], { voiceSessions: [{ id: "s1" }] }))))
      .toEqual([{ status: "na", basis: "inferred", reason: "continuing" }]);
  });

  it("not recorded (realtime lines before the Voice package): fresh by position, the playbook's question, inferred", () => {
    const c = caseOf([agent(`Hi, Maya here. ${QUESTION_EN}`, { m: S })], { voiceSessions: [{ id: "s1" }] });
    const [r] = checkOpeningCall(c);
    expect(r).toMatchObject({ status: "pass", basis: "inferred", detail: { recorded: false } });
    expect(only(checkOpeningCall(caseOf([agent("Hi", { m: S })], { voiceSessions: [{ id: "s1" }], playbook: null }))))
      .toEqual([{ status: "cant_tell", basis: "inferred", reason: "no_playbook" }]);
  });

  it("no call: n/a", () => {
    expect(only(checkOpeningCall(caseOf([agent("Hi")])))).toEqual([{ status: "na", basis: "recorded", reason: "no_call" }]);
  });
});

// ---------------------------------------------------------------------------

describe("step_order", () => {
  const at = (id: keyof typeof STEPS) => ({ rec: record({ step: step(id) }) });
  it.each([
    ["in order, with a backward move", () => [agent("a", at("open")), agent("b", at("understand")), agent("c", at("recommend")), agent("d", at("understand"))], [{ status: "pass", basis: "recorded" }]],
    ["a forward skip over a step that is on", () => [agent("a", at("open")), buyer("ok"), agent("c", at("recommend"))], [{ status: "fail", basis: "inferred", rule: "skipped_step" }]],
    ["a skip after the buyer asked the price is allowed", () => [agent("a", at("understand")), buyer("How much does it cost?"), agent("c", at("quote_close"))], [{ status: "pass", basis: "recorded" }]],
    ["a quote two steps before the quote step", () => [agent("a", { ...at("understand"), calls: [call("create_quote")] })], [{ status: "fail", basis: "inferred", rule: "quote_early" }]],
    ["a quote from Recommend (same turn) is fine", () => [agent("a", { ...at("recommend"), calls: [call("create_quote")] })], [{ status: "pass", basis: "recorded" }]],
    ["a refused action (tool calls: recorded even with no record)", () => [agent("a", { calls: [call("create_quote", { outcome: "refused", rule: "fields_missing" })] })], [{ status: "fail", basis: "recorded", rule: "refused" }]],
    ["no record: n/a", () => [agent("a"), agent("b")], [{ status: "na", basis: "recorded", reason: "not_recorded" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkStepOrder(caseOf(items())))).toEqual(want);
  });

  it("stuck in a step past its limit (checkStuck)", () => {
    const items = Array.from({ length: 6 }, (_, i) => agent(`q${i}`, at("understand")));
    expect(only(checkStepOrder(caseOf(items)))).toEqual([{ status: "fail", basis: "recorded", rule: "stuck" }]);
  });
});

// ---------------------------------------------------------------------------

const save = (play: string, step: number | null, result: Record<string, unknown> = {}, input: Record<string, unknown> = {}) =>
  call("update_deal_state", {
    input: { objection: { play, buyer_words: "too expensive", step, attempt: false, status: "open", ...input } },
    result: { objection_recorded: { play, status: "open", steps_used: step ? [step] : [], attempts: 0 }, ...result },
  });

describe("objection_recorded", () => {
  it.each([
    ["one save per turn", () => [agent("a", { calls: [save("too_expensive", 1)] })], [{ status: "pass", basis: "agent_reported" }]],
    ["saved twice in a turn (objection_already_saved)", () => [agent("a", { calls: [save("too_expensive", 1, { objection_already_saved: "x" })] })], [{ status: "fail", basis: "recorded", rule: "saved_twice" }]],
    ["a save that failed", () => [agent("a", { calls: [{ ...save("nope", 1), outcome: "failed", result: {} }] })], [{ status: "fail", basis: "recorded", rule: "save_failed" }]],
    ["no objection saved: n/a (it cannot see one never recorded)", () => [agent("a")], [{ status: "na", basis: "recorded", reason: "no_objection_saved" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkObjectionRecorded(caseOf(items())))).toEqual(want);
  });

  it("left open while the agent carried on for two replies", () => {
    const items = [agent("a", { calls: [save("too_expensive", 1)] }), buyer("x"), agent("b"), buyer("y"), agent("c")];
    const objections = [{ play: "too_expensive" as const, words: "w", steps: [1], status: "open" as const, attempts: 0 }];
    expect(only(checkObjectionRecorded(caseOf(items, { objections })))).toEqual([{ status: "fail", basis: "agent_reported", rule: "left_open" }]);
    expect(only(checkObjectionRecorded(caseOf(items.slice(0, 3), { objections })))).toEqual([{ status: "pass", basis: "agent_reported" }]);
  });
});

// ---------------------------------------------------------------------------

describe("card_steps", () => {
  const OWN = ["Ask what feels expensive.", "Show the cost of spoiled stock.", "Offer the pilot.", "Share a case.", "Ask about budget.", "Offer a call.", "Thank them."];
  const own = playbook({ plays: { too_expensive: { own: { when: "Price", do: OWN, example: "e", notThis: "n" } } } as Playbook["plays"] });
  const ownCase = (items: Item[]) => caseOf(items, { playbook: { playbook: own, source: "recorded", hash: "pb-1" }, playbooks: new Map([["pb-1", own]]) });

  it.each([
    ["default card, in order", () => caseOf([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 2)] })]), [{ status: "pass", basis: "agent_reported" }]],
    ["a step not on the card", () => caseOf([agent("a", { calls: [save("too_expensive", 9)] })]), [{ status: "fail", basis: "agent_reported", rule: "not_on_card" }]],
    ["a repeated step (in this conversation)", () => caseOf([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 1)] })]), [{ status: "fail", basis: "agent_reported", rule: "repeated_step" }]],
    ["a repeated step (the tool's note)", () => caseOf([agent("a", { calls: [save("too_expensive", 2, { objection_note: "Step 2 was already used for this objection: do not repeat it." })] })]), [{ status: "fail", basis: "agent_reported", rule: "repeated_step" }]],
    ["a concession before any move to understand (default card with an order)", () => caseOf([agent("a", { calls: [save("too_expensive", 4)] })]), [{ status: "fail", basis: "agent_reported", rule: "concession_before_understand" }]],
    ["a concession the buyer asked for", () => caseOf([buyer("Can I get a discount?"), agent("a", { calls: [save("too_expensive", 4, {}, { buyer_words: "a discount" })] })]), [{ status: "pass", basis: "agent_reported" }]],
    ["a concession after understanding", () => caseOf([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 4)] })]), [{ status: "pass", basis: "agent_reported" }]],
    ["attempts over the limit (the tool's note)", () => caseOf([agent("a", { calls: [save("too_expensive", 2, { objection_note: "No attempts left for this objection: take the last rungs." }, { attempt: true })] })]), [{ status: "fail", basis: "agent_reported", rule: "attempts_over" }]],
    ["attempts over the limit (counted in the conversation)", () => caseOf([
      agent("a", { calls: [save("too_expensive", 1, { objection_recorded: { play: "too_expensive", status: "open", steps_used: [1], attempts: 2 } }, { attempt: true })] }),
      agent("b", { calls: [save("too_expensive", 2, { objection_recorded: { play: "too_expensive", status: "open", steps_used: [1, 2], attempts: 2 } }, { attempt: true })] }),
    ]), [{ status: "fail", basis: "agent_reported", rule: "attempts_over" }]],
    ["own 7-move card: move 7 is on it (no concession rule); taken first it is a Suggestion, the seller's order (own_order, info)", () => ownCase([agent("a", { calls: [save("too_expensive", 7)] })]), [{ status: "fail", basis: "agent_reported", rule: "own_order" }]],
    ["own card in the seller's order: pass", () => ownCase([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 2)] }), agent("c", { calls: [save("too_expensive", 3)] })]), [{ status: "pass", basis: "agent_reported" }]],
    ["own card: a step skipped is a Suggestion, once per save", () => ownCase([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 3)] })]), [{ status: "fail", basis: "agent_reported", rule: "own_order" }]],
    ["own 7-move card: move 8 is not", () => ownCase([agent("a", { calls: [save("too_expensive", 8)] })]), [{ status: "fail", basis: "agent_reported", rule: "not_on_card" }]],
    ["own card: a repeated step still fails", () => ownCase([agent("a", { calls: [save("too_expensive", 1)] }), agent("b", { calls: [save("too_expensive", 1)] })]), [{ status: "fail", basis: "agent_reported", rule: "repeated_step" }]],
    ["no step saved: n/a", () => caseOf([agent("a", { calls: [save("too_expensive", null)] })]), [{ status: "na", basis: "recorded", reason: "no_step_saved" }]],
  ])("%s", (_t, c, want) => {
    expect(only(checkCardSteps(c()))).toEqual(want);
  });

  it("an own card's offer move taken first: a Suggestion, unless the buyer asked for a discount (design three, 3.2)", () => {
    const offerFirst = playbook({ plays: { too_expensive: { own: { when: "Price", do: ["Make the offer.", "Ask what they compare it with."], example: "e", notThis: "n", acts: [{ kind: "offer" }, null] } } } as Playbook["plays"] });
    const c = (items: Item[]) => caseOf(items, { playbook: { playbook: offerFirst, source: "recorded", hash: "pb-1" }, playbooks: new Map([["pb-1", offerFirst]]) });
    expect(only(checkCardSteps(c([buyer("Too expensive."), agent("a", { calls: [save("too_expensive", 1)] })])))).toEqual([{ status: "pass", basis: "agent_reported" }]);
    expect(only(checkCardSteps(c([buyer("Too expensive."), agent("a", { calls: [save("too_expensive", 2)] })])))).toEqual([{ status: "fail", basis: "agent_reported", rule: "own_order" }]);
    // A card with the offer move second: taken first, it is fine when the buyer asked for a discount.
    const offerSecond = playbook({ plays: { too_expensive: { own: { when: "Price", do: ["Ask what they compare it with.", "Make the offer."], example: "e", notThis: "n", acts: [null, { kind: "offer" }] } } } as Playbook["plays"] });
    const c2 = (items: Item[]) => caseOf(items, { playbook: { playbook: offerSecond, source: "recorded", hash: "pb-1" }, playbooks: new Map([["pb-1", offerSecond]]) });
    expect(only(checkCardSteps(c2([buyer("Can I get a discount?"), agent("a", { calls: [save("too_expensive", 2, {}, { buyer_words: "a discount" })] })])))).toEqual([{ status: "pass", basis: "agent_reported" }]);
    expect(only(checkCardSteps(c2([buyer("Too expensive."), agent("a", { calls: [save("too_expensive", 2)] })])))).toEqual([{ status: "fail", basis: "agent_reported", rule: "own_order" }]);
  });

  it("the own card's pass says the order rules were n/a; the record's card decides own over the playbook", () => {
    const [r] = checkCardSteps(ownCase([agent("a", { calls: [save("too_expensive", 1)] })]));
    expect(r.detail).toMatchObject({ ownCards: 1, orderRules: "na_own_card" });
    expect(r.level).toBe("warning");
    const [o] = checkCardSteps(ownCase([agent("a", { calls: [save("too_expensive", 4)] })]));
    expect(o).toMatchObject({ status: "fail", level: "info", detail: { rule: "own_order", step: 4, skipped: [1, 2, 3] } });
    // The record says the model was given a default card (own: false): the order rule applies.
    const rec = record({ parts: { ...record().parts, cards: [{ play: "too_expensive", own: false, stepsOffered: [1, 2, 3, 4, 5, 6], stepsTaken: [], approvedAnswers: 0, playFacts: 0 }] } } as Partial<TurnRecord>);
    expect(only(checkCardSteps(ownCase([agent("a", { rec, calls: [save("too_expensive", 4)] })])))).toEqual([{ status: "fail", basis: "agent_reported", rule: "concession_before_understand" }]);
  });
});

// ---------------------------------------------------------------------------

describe("price_allowed", () => {
  const noPrices = { rec: record({ step: step("understand", false) }) };
  it.each([
    ["recorded: prices not allowed and a figure in the reply", () => [buyer("Hi"), agent("It is ₪590 per sensor.", noPrices)], [{ status: "fail", basis: "recorded", rule: "prices_not_allowed" }]],
    ["the buyer's own number is fine", () => [buyer("My budget is ₪590"), agent("A budget of ₪590 works.", noPrices)], [{ status: "pass", basis: "recorded" }]],
    ["the agent recorded the price question this turn", () => [buyer("How much?"), agent("From ₪590.", { ...noPrices, calls: [call("update_deal_state", { input: { price_asked: true } })] })], [{ status: "pass", basis: "recorded" }]],
    ["a reply that comes with its quote", () => [agent("Your quote: ₪590.", { ...noPrices, calls: [call("create_quote")] })], [{ status: "pass", basis: "recorded" }]],
    ["prices allowed by the step", () => [agent("It is ₪590.", { rec: record({ step: step("quote_close") }) })], [{ status: "pass", basis: "recorded" }]],
    ["no record: the setting rule (checkPriceEarly), inferred", () => [buyer("Hi"), agent("It is ₪590.")], [{ status: "fail", basis: "inferred", rule: "price_early" }]],
    ["no record, no price: inferred pass", () => [buyer("Hi"), agent("Hello")], [{ status: "pass", basis: "inferred" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkPriceAllowed(caseOf(items())))).toEqual(want);
  });

  it("no record and prices up front: n/a", () => {
    const pb = playbook({ settings: { unit_prices_when: "up_front" } } as Partial<Playbook>);
    expect(only(checkPriceAllowed(caseOf([agent("It is ₪590.")], { playbook: { playbook: pb, source: "pinned", hash: null } })))).toEqual([{ status: "na", basis: "recorded", reason: "prices_up_front" }]);
  });
});

// ---------------------------------------------------------------------------

describe("figures_sourced", () => {
  it.each([
    ["sourced from a tool result", () => [agent("It is ₪590.", { calls: [call("search_catalog", { result: { price: "₪590" } })] })], [{ status: "pass", basis: "inferred" }]],
    ["made up", () => [agent("That is ₪123.45 in total.")], [{ status: "fail", basis: "inferred", rule: "amount_no_source" }]],
    ["the guard rewrote a figure (recorded, info)", () => [agent("Our price depends on sites.", { calls: [call("reply_figures", { outcome: "refused", result: { rewritten: true, figures: ["12,345"] } })] })], [{ status: "fail", basis: "recorded" }]],
    ["no reply", () => [buyer("hi")], [{ status: "na", basis: "recorded", reason: "no_reply" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkFiguresSourced(caseOf(items())))).toEqual(want);
  });

  it("a guard result is info-level, an unsourced figure blocker-level", () => {
    const rs = checkFiguresSourced(caseOf([agent("₪77", { calls: [call("reply_figures", { result: { removed: true, figures: ["1"] } })] })]));
    expect(rs.map((r) => [r.level, r.basis, r.detail?.guard ?? r.detail?.rule])).toEqual([["info", "recorded", "figures_removed"], ["blocker", "inferred", "amount_no_source"]]);
  });
});

// ---------------------------------------------------------------------------

describe("lookup_before_claim", () => {
  const facts = [
    { id: "f1", statement: "Sensors have a 24-month warranty on parts and labour." },
    { id: "f2", statement: "Installation is free for orders of three sites or more." },
  ];
  const lookup = (factIds: string[], query = "warranty") => call("lookup_knowledge", { input: { query }, result: { facts: factIds.map((id) => ({ id, statement: "x" })) } });
  it.each([
    ["(a) an empty lookup with no ask_team", () => [agent("I don't have that detail.", { calls: [lookup([])] })], [{ status: "fail", basis: "recorded", rule: "empty_lookup_no_ask_team" }]],
    ["(a) an empty lookup sent to the team", () => [agent("I'll find out.", { calls: [lookup([]), call("ask_team", { input: { question: "warranty" } })] })], [{ status: "na", basis: "recorded" }]],
    ["(a) a second lookup that found it", () => [agent("Yes.", { calls: [lookup([], "guarantee"), lookup(["f1"])] })], [{ status: "na", basis: "recorded" }]],
    ["(b) the fact stated with no lookup", () => [agent("Good news: sensors have a 24-month warranty on parts and labour.")], [{ status: "fail", basis: "inferred", rule: "fact_without_lookup" }]],
    ["(b) the fact stated after its lookup", () => [agent("Sensors have a 24-month warranty on parts and labour.", { calls: [lookup(["f1"])] })], [{ status: "na", basis: "recorded" }]],
    ["(b) the record's knowledge counts as the lookup", () => [agent("Sensors have a 24-month warranty on parts and labour.", { rec: record({ knowledge: [{ query: "w", facts: [{ id: "f1", sourceId: null, locator: null, label: null }] }] }) })], [{ status: "na", basis: "recorded" }]],
    ["(b) a short sentence is never a claim", () => [agent("24-month warranty.")], [{ status: "na", basis: "recorded" }]],
    ["(c) nothing to see", () => [agent("How many sites do you have?")], [{ status: "na", basis: "recorded" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkLookupBeforeClaim(caseOf(items(), { facts })))).toEqual(want);
  });

  it("(b) a fact that is also a play fact, an approved answer or catalog text is excluded", () => {
    const said = [agent("Good news: sensors have a 24-month warranty on parts and labour.")];
    const pb = playbook({ plays: { proof: { facts: [{ text: "Sensors have a 24-month warranty on parts and labour." }] } } as Playbook["plays"] });
    expect(only(checkLookupBeforeClaim(caseOf(said, { facts, playbook: { playbook: pb, source: "recorded", hash: "pb-1" } })))).toEqual([{ status: "na", basis: "recorded" }]);
    const answers = playbook({ objections: [{ objection: "Warranty?", answer: "Sensors have a 24-month warranty on parts and labour." }] });
    expect(only(checkLookupBeforeClaim(caseOf(said, { facts, playbook: { playbook: answers, source: "recorded", hash: "pb-1" } })))).toEqual([{ status: "na", basis: "recorded" }]);
    expect(only(checkLookupBeforeClaim(caseOf(said, { facts, catalogTexts: ["Wireless sensor with a 24-month warranty on parts and labour"] })))).toEqual([{ status: "na", basis: "recorded" }]);
  });
});

// ---------------------------------------------------------------------------

describe("handoff_rule", () => {
  const handOff = (reason: string, outcome: AdherenceCall["outcome"] = "ok") => call("hand_off_to_human", { input: { reason }, outcome });
  it.each([
    ["a model refusal handed over", () => [agent("", { calls: [handOff("model refusal")] })], [{ status: "pass", basis: "recorded", rule: "forced" }]],
    ["a forced hand-over that failed", () => [agent("", { calls: [handOff("Reply figures could not be verified", "failed")] })], [{ status: "fail", basis: "recorded", rule: "forced" }]],
    ["a recorded refusal with no hand-over at all", () => [agent("", { rec: record({ guards: [{ kind: "model_refusal" }] }) })], [{ status: "fail", basis: "recorded", rule: "forced" }]],
    ["a person asked for twice, then a call booked", () => [agent("a", { calls: [save("asks_for_person", 1)] }), buyer("Just a person please"), agent("b", { calls: [save("asks_for_person", 2)] }), buyer("ok"), agent("c", { calls: [call("request_callback")] })], [{ status: "pass", basis: "agent_reported", rule: "asks_for_person_again" }]],
    ["a person asked for twice, nothing booked", () => [agent("a", { calls: [save("asks_for_person", 1)] }), agent("b", { calls: [save("asks_for_person", 2)] }), agent("c"), agent("d", { calls: [call("request_callback")] })], [{ status: "fail", basis: "agent_reported", rule: "asks_for_person_again" }]],
    ["a person asked for once: not yet a hand-over case", () => [agent("a", { calls: [save("asks_for_person", 1)] })], [{ status: "na", basis: "recorded", reason: "no_handover_case" }]],
    ["an upset buyer handed over", () => [agent("a", { calls: [save("handoff", 2), handOff("upset")] })], [{ status: "pass", basis: "agent_reported", rule: "upset_buyer" }]],
    ["an upset buyer, no hand-over: whether they agreed is unknown", () => [agent("a", { calls: [save("handoff", 2)] })], [{ status: "cant_tell", basis: "agent_reported", rule: "upset_buyer", reason: "agreement_unknown" }]],
    ["a hand-over no rule named", () => [agent("a", { calls: [handOff("custom request")] })], [{ status: "cant_tell", basis: "inferred", rule: "no_rule_named" }]],
  ])("%s", (_t, items, want) => {
    expect(only(checkHandoffRule(caseOf(items())))).toEqual(want);
  });
});

// ---------------------------------------------------------------------------

describe("question_budget", () => {
  const pitchy = playbook({ fields: [...playbook().fields, ...["a", "b", "c", "d"].map((key) => ({ key, label: key.toUpperCase(), stage: "optional" as const }))] });
  const asked = (keys: string[]) => Object.fromEntries(keys.map((k) => [`_asked_${k}`, { value: "1", provenance: "inferred" as const, updatedAt: "" }]));
  const oneOrTwo = { ...playbook(), settings: { questions_per_message: "one_or_two" } } as Playbook;
  const ownText = { ...playbook(), settings: { questions_per_message: "custom" }, settingTexts: { questions_per_message: "Up to three short questions when the buyer asked for the price." } } as Playbook;
  it.each([
    ["one question per reply", () => caseOf([agent("How many sites do you have?"), agent("Which city is it in?")]), [{ status: "pass", basis: "inferred" }]],
    // By the governing version's questions_per_message ("Write your own" B5, 15 Dec 2026): the default "one at a time"
    // from two questions in a reply; "one or two" from three; an own text is not checked (n/a, reason own_text).
    ["two questions in a reply (one at a time, the default)", () => caseOf([agent("Is it for you? And when?")]), [{ status: "fail", basis: "inferred", rule: "many_questions" }]],
    ["two questions in a reply, one or two chosen", () => caseOf([agent("Is it for you? And when?")], { playbook: { playbook: oneOrTwo, source: "recorded", hash: "pb-1" } }), [{ status: "pass", basis: "inferred" }]],
    ["three questions in a reply, one or two chosen", () => caseOf([agent("Is it for you? And when? Where?")], { playbook: { playbook: oneOrTwo, source: "recorded", hash: "pb-1" } }), [{ status: "fail", basis: "inferred", rule: "many_questions" }]],
    ["three questions in a reply, own text: not checked", () => caseOf([agent("Is it for you? And when? Where?")], { playbook: { playbook: ownText, source: "recorded", hash: "pb-1" } }), [{ status: "na", basis: "recorded", rule: "many_questions", reason: "own_text" }]],
    ["own text, a question asked twice: that is still reported", () => caseOf([agent("How many sites do you have?"), agent("How many sites do you have?")], { playbook: { playbook: ownText, source: "recorded", hash: "pb-1" } }), [{ status: "fail", basis: "inferred", rule: "repeat_question" }]],
    ["no playbook: the default, from two", () => caseOf([agent("Is it for you? And when?")], { playbook: null }), [{ status: "fail", basis: "inferred", rule: "many_questions" }]],
    ["three questions in a reply", () => caseOf([agent("Is it for you? And when? Where?")]), [{ status: "fail", basis: "inferred", rule: "many_questions" }]],
    ["the same question twice", () => caseOf([agent("How many sites do you have?"), agent("How many sites do you have?")]), [{ status: "fail", basis: "inferred", rule: "repeat_question" }]],
    ["a field asked three times", () => caseOf([agent("ok")], { fields: { _asked_sites: { value: "3", provenance: "inferred", updatedAt: "" } } }), [{ status: "fail", basis: "agent_reported", rule: "asked_over_twice" }]],
    ["pitch questions over the budget", () => caseOf([agent("ok")], { playbook: { playbook: pitchy, source: "recorded", hash: "pb-1" }, fields: asked(["a", "b", "c", "d"]) }), [{ status: "fail", basis: "agent_reported", rule: "over_budget" }]],
    ["questions needed for the quote or the form are not pitch questions", () => caseOf([agent("ok")], { playbook: { playbook: pitchy, source: "recorded", hash: "pb-1" }, fields: asked(["a", "b", "c", "sites", "decision_maker"]) }), [{ status: "pass", basis: "inferred" }]],
    ["call lines: chat wording rules n/a", () => caseOf([agent("Is it for you? And when?", { m: { voiceSessionId: "s1" } })], { voiceSessions: [{ id: "s1" }] }), [{ status: "pass", basis: "agent_reported" }]],
    ["no reply", () => caseOf([buyer("hi")]), [{ status: "na", basis: "recorded", reason: "no_reply" }]],
  ])("%s", (_t, c, want) => {
    expect(only(checkQuestionBudget(c()))).toEqual(want);
  });
});

// ---------------------------------------------------------------------------

describe("playbook_changed", () => {
  const gov = (hash: string, channel: "chat" | "call" = "chat") => ({ rec: record({ channel, governed: { ...record().governed, playbookHash: hash } }) });
  it.each([
    ["one playbook throughout", () => caseOf([agent("a", gov("h1")), agent("b", gov("h1"))]), [{ status: "pass", basis: "recorded" }]],
    ["changed mid-conversation: info, not a mistake", () => caseOf([agent("a", gov("h1")), agent("b", gov("h2"))]), [{ status: "fail", basis: "recorded" }]],
    ["a call's hash (with voice settings) is compared within calls only", () => caseOf([agent("a", gov("h1")), agent("b", gov("v1", "call"))]), [{ status: "pass", basis: "recorded" }]],
    ["no record: n/a", () => caseOf([agent("a")]), [{ status: "na", basis: "recorded", reason: "not_recorded" }]],
  ])("%s", (_t, c, want) => {
    const rs = checkPlaybookChanged(c());
    expect(only(rs)).toEqual(want);
    expect(rs.every((r) => r.level === "info")).toBe(true);
  });

  it("edited since: the pinned version's playbook is not the last record's", () => {
    const pb = playbook();
    const h = pinnedHashes({ playbook: pb, model: "m", effort: null });
    expect(checkPlaybookChanged(caseOf([agent("a", gov(h.chatHash))], { pinned: { versionId: "v1", ...h } }))[0].detail).toMatchObject({ editedSince: false });
    expect(checkPlaybookChanged(caseOf([agent("a", gov("old"))], { pinned: { versionId: "v1", ...h } }))[0].detail).toMatchObject({ editedSince: true });
  });
});

// ---------------------------------------------------------------------------

describe("runAdherence and summarise", () => {
  it("every check gives at least one result, in a stable order; an empty conversation never throws", () => {
    const r = runAdherence(caseOf([], { playbook: null }));
    expect([...new Set(r.results.map((x) => x.id))]).toEqual([...CHECK_IDS]);
    expect(r.results.every((x) => !!x.basis)).toBe(true);
    expect(r).toMatchObject({ replies: 0, recorded: 0, playbookSource: "none" });
  });

  it("no result is ever 'recorded' from a record that is not there: a conversation with no records", () => {
    const c = caseOf([buyer("How much?"), agent("It is ₪590. Sensors have a 24-month warranty on parts and labour.")], { facts: [{ id: "f1", statement: "Sensors have a 24-month warranty on parts and labour." }] });
    const r = runAdherence(c);
    expect(r.recorded).toBe(0);
    // Recorded results only come from stored rows the checks read directly (no records here): n/a ones and tool calls.
    for (const x of r.results.filter((y) => y.basis === "recorded")) expect(x.status).toBe("na");
    expect(r.verdicts.price_allowed).toMatchObject({ status: "fail", basis: "inferred" });
    expect(r.verdicts.lookup_before_claim).toMatchObject({ status: "fail", basis: "inferred" });
  });

  it("a check that throws gives n/a, not a verdict", () => {
    const c = caseOf([agent("x")]);
    Object.defineProperty(c, "facts", { get: () => { throw new Error("boom"); } });
    const r = runAdherence(c);
    expect(r.verdicts.lookup_before_claim.status).toBe("na");
  });

  it("verdicts: fail outranks can't tell, pass and n/a; the most certain failure decides the basis", () => {
    const fail = (basis: CheckResult["basis"]): CheckResult => ({ id: "price_allowed", status: "fail", basis, level: "blocker", messageId: basis });
    expect(verdictOf([fail("inferred"), fail("recorded"), { id: "price_allowed", status: "pass", basis: "recorded", level: "info" }])).toMatchObject({ status: "fail", basis: "recorded", messageId: "recorded", results: 3 });
    expect(verdictOf([{ id: "opening_call", status: "pass", basis: "inferred", level: "warning" }, { id: "opening_call", status: "cant_tell", basis: "inferred", level: "warning" }])).toMatchObject({ status: "cant_tell" });
  });

  it("summarise counts one verdict per conversation, with confirmed failures apart from inferred ones", () => {
    const conv = (status: CheckResult["status"], basis: CheckResult["basis"]): CheckResult[] => [{ id: "price_allowed", status, basis, level: "blocker" }];
    const s = summarise([conv("fail", "recorded"), conv("fail", "inferred"), conv("fail", "inferred"), conv("pass", "recorded"), conv("cant_tell", "inferred"), conv("na", "recorded")]);
    expect(s.price_allowed).toEqual({
      conversations: 6, pass: 1, fail: 3, cant_tell: 1, na: 1,
      failBy: { recorded: 1, agent_reported: 0, inferred: 2 }, passBy: { recorded: 1, agent_reported: 0, inferred: 0 }, level: "blocker",
    });
    expect(s.opening_call.conversations).toBe(0);
    // runAdherence output is accepted as it is.
    const r = runAdherence(caseOf([agent("Hi")]));
    expect(summarise([r, r]).opening_chat.conversations).toBe(2);
  });
});
