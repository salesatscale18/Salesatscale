/**
 * Agent trace WP1 (lib/trace): the pure record builder, field by field, the stable hash, the keep-period resolver and
 * the opener source. No db, no model.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { buildId, buildTurnRecord, cardsOf, guardsOf, knowledgeOf, objectionOf, openingOf, playbookText, stableCounts, stepOf, type TraceCall, type TraceVersion } from "@/lib/trace/build";
import { sha256, stable, stableHash, toolsHash } from "@/lib/trace/hash";
import { DEFAULT_TRACE_KEEP_DAYS, parseTraceKeepDays, resolveTraceKeepDays, TRACE_KEEP_DAYS, traceKeepDaysOf } from "@/lib/trace/retention";

const playbook = (extra: Partial<Playbook> = {}): Playbook => ({ ...defaultPlaybook("Polar", 700), ...extra });
const version = (p: Playbook = playbook(), extra: Partial<TraceVersion> = {}): TraceVersion => ({ id: "v-1", number: 3, status: "draft", playbook: p, model: "claude-x", effort: "medium", ...extra });
const ok = (name: string, input: unknown, result: Record<string, unknown>, view?: string | null): TraceCall => ({ name, input, outcome: "ok", result, view: view ?? null });

describe("hash", () => {
  it("stable JSON does not depend on key order; sha256 is hex", () => {
    expect(stable({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } })).toBe(stable({ a: { c: null, d: [2, { x: 2, y: 1 }] }, b: 1 }));
    expect(stableHash({ b: 1, a: 2 })).toBe(stableHash({ a: 2, b: 1 }));
    expect(sha256("x")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("toolsHash is the same key as lib/agent/llm.ts (sha256 of the list's JSON)", () => {
    const tools = [{ name: "a", input_schema: { type: "object" } }];
    expect(toolsHash(tools)).toBe(sha256(JSON.stringify(tools)));
  });

  it("a draft playbook edit changes the playbook hash; model and effort count too", () => {
    const a = playbookText(version());
    expect(playbookText(version()).hash).toBe(a.hash);
    expect(playbookText(version(playbook({ tone: "Warm." }))).hash).not.toBe(a.hash);
    expect(playbookText(version(undefined, { model: "claude-y" })).hash).not.toBe(a.hash);
    expect(playbookText(version(undefined, { effort: "high" })).hash).not.toBe(a.hash);
    expect(a.hash).toBe(sha256(a.body));
    // Voice settings count on calls only.
    expect(playbookText(version(undefined, { voiceSettings: { x: 1 } })).hash).toBe(a.hash);
    expect(playbookText(version(undefined, { voiceSettings: { x: 1 } }), { call: true }).hash).not.toBe(a.hash);
  });
});

describe("retention resolver", () => {
  it("the company's period: one of the list, else 90; 0 = until deleted", () => {
    expect(TRACE_KEEP_DAYS).toEqual([30, 90, 180, 365, 0]);
    expect(DEFAULT_TRACE_KEEP_DAYS).toBe(90);
    expect(resolveTraceKeepDays(null)).toBe(90);
    expect(resolveTraceKeepDays(undefined)).toBe(90);
    expect(resolveTraceKeepDays(0)).toBe(0);
    expect(resolveTraceKeepDays(365)).toBe(365);
    expect(resolveTraceKeepDays(45)).toBe(90);
    expect(traceKeepDaysOf("30")).toBe(30);
    expect(traceKeepDaysOf("")).toBeNull();
    expect(traceKeepDaysOf(true)).toBeNull();
    expect(parseTraceKeepDays(new Map([["traceKeepDays", "180"]]))).toBe(180);
    expect(parseTraceKeepDays(new Map([["traceKeepDays", "7"]]))).toBe(90);
  });

  it("only an integer number or a canonical string of digits is a value", () => {
    for (const v of [30, 90, 180, 365, 0]) {
      expect(traceKeepDaysOf(v)).toBe(v);
      expect(traceKeepDaysOf(String(v))).toBe(v);
    }
    // Number("") is 0, Number(" ") is 0, Number([]) is 0, Number("0.0") is 0, Number(null) is 0: none of them is a value.
    for (const v of ["", " ", "\t", " 90", "90 ", "090", "00", "0.0", "90.0", "1e2", "0x1e", "+90", "-0", [], [90], ["90"], {}, null, undefined, true, false, 90.5, -30, NaN, Infinity, 45, "45"]) {
      expect(traceKeepDaysOf(v), JSON.stringify(v) ?? String(v)).toBeNull();
    }
    // Not a value: the default applies, and the setter refuses it (saveTraceKeepDays returns "invalid" on null).
    expect(resolveTraceKeepDays(null)).toBe(DEFAULT_TRACE_KEEP_DAYS);
    expect(parseTraceKeepDays(new Map([["traceKeepDays", " "]]))).toBe(DEFAULT_TRACE_KEEP_DAYS);
    expect(parseTraceKeepDays(new Map([["traceKeepDays", "0.0"]]))).toBe(DEFAULT_TRACE_KEEP_DAYS);
    expect(parseTraceKeepDays(new Map([["traceKeepDays", "0"]]))).toBe(0);
  });
});

describe("buildId", () => {
  it("the commit's first 7 characters, else dev", () => {
    expect(buildId({ VERCEL_GIT_COMMIT_SHA: "abcdef0123456" })).toBe("abcdef0");
    expect(buildId({})).toBe("dev");
  });
});

describe("step", () => {
  it("is the pure stage at turn start", () => {
    const s = stepOf({ ...NO_STAGE_FACTS, playbook: playbook(), fields: {}, objections: [], agentMessages: 1 });
    expect(s).toMatchObject({ number: expect.any(Number), paused: false, pricesAllowed: expect.any(Boolean), missingForQuote: ["Business type", "Number of sites"] });
    expect(typeof s!.id).toBe("string");
    expect(stepOf(null)).toBeNull();
  });

  it("an open objection pauses it", () => {
    const s = stepOf({ ...NO_STAGE_FACTS, playbook: playbook(), fields: {}, objections: [{ play: "too_expensive", words: "too much", steps: [1], status: "open", attempts: 0 }], agentMessages: 2 });
    expect(s!.paused).toBe(true);
  });
});

describe("guards", () => {
  it("names every guard kind the chat turn has", () => {
    const calls: TraceCall[] = [
      { name: "check_offer", input: {}, outcome: "refused", rule: "No price objection recorded", result: { ok: false } },
      { name: "create_quote", input: {}, outcome: "failed", result: { ok: false, error: "x" } },
      { name: "reply_figures", input: {}, outcome: "refused", rule: "Figures not from a tool", result: { figures: ["₪500"], rewritten: true } },
      { name: "reply_figures", input: {}, outcome: "failed", rule: "Figures not from a tool", result: { figures: ["₪400", "₪300"], removed: true } },
      { name: "reply_figures", input: {}, outcome: "failed", rule: "Figures not from a tool", result: { figures: ["₪1"], handedOff: true } },
    ];
    const g = guardsOf(calls, { modelRefusal: true, emptyRetried: true, modelRetries: 2, maxRounds: true, fixedReply: "handoff", linkAppended: true });
    expect(g).toEqual([
      { kind: "tool_refused", tool: "check_offer", rule: "No price objection recorded" },
      { kind: "tool_failed", tool: "create_quote" },
      { kind: "figures_rewrite", rule: "Figures not from a tool", detail: "₪500" },
      { kind: "figures_removed", rule: "Figures not from a tool", detail: "₪400, ₪300" },
      { kind: "figures_handoff", rule: "Figures not from a tool", detail: "₪1" },
      { kind: "model_refusal" },
      { kind: "empty_retry" },
      { kind: "model_retry" },
      { kind: "model_retry" },
      { kind: "max_rounds" },
      { kind: "fixed_reply", code: "handoff" },
      { kind: "link_appended" },
    ]);
    expect(guardsOf([ok("search_catalog", {}, { ok: true })])).toEqual([]);
  });
});

describe("objection (agent reported)", () => {
  it("the last save of the turn, with the tool's record and a repeat save", () => {
    const save = (step: number | null, status: string, extra: Record<string, unknown> = {}) => ok(
      "update_deal_state", { objection: { play: "too_expensive", buyer_words: "too much", step, attempt: step === 2, status } },
      { ok: true, objection_recorded: { play: "too_expensive", status, steps_used: step ? [1, step] : [1], attempts: step === 2 ? 1 : 0 }, ...extra },
    );
    expect(objectionOf([save(1, "open"), save(2, "open", { objection_already_saved: "x" })])).toEqual({
      play: "too_expensive", step: 2, attempt: true, status: "open", stepsUsed: [1, 2], attempts: 1, repeatSave: true,
    });
    expect(objectionOf([save(null, "settled")])).toMatchObject({ step: null, attempt: false, status: "settled", repeatSave: false });
    expect(objectionOf([ok("update_deal_state", { objection: null }, { ok: true })])).toBeNull();
    expect(objectionOf([{ ...save(1, "open"), outcome: "refused" }])).toBeNull();
  });
});

describe("knowledge", () => {
  it("fact ids from the result, source and locator from the memo only; the query masked", () => {
    const k = knowledgeOf([
      ok("lookup_knowledge", { query: "warranty for card 4111 1111 1111 1111" }, { ok: true, facts: [{ id: "f1", topic: "W", fact: "24 months", source: "Sheet" }, { id: "f2", topic: "W", fact: "x", source: null }] }),
      ok("lookup_knowledge", { query: "nothing" }, { ok: true, facts: [] }),
    ], [{ id: "f1", sourceId: "s1", locator: "p.2", label: "Sheet" }]);
    expect(k).toEqual([
      { query: expect.not.stringContaining("4111 1111 1111 1111"), facts: [{ id: "f1", sourceId: "s1", locator: "p.2", label: "Sheet" }, { id: "f2", sourceId: null, locator: null, label: null }] },
      { query: "nothing", facts: [] },
    ]);
  });
});

describe("privacy: card numbers masked before the query is cut", () => {
  it("a card number straddling the 500th character is masked whole (no digits of it kept)", () => {
    const card = "4111 1111 1111 1111";
    // The card starts 8 characters before the cut: cut first, then masked, would keep "4111 111" (too short to mask).
    const query = "x ".repeat(246) + card + " tail";
    const [k] = knowledgeOf([ok("lookup_knowledge", { query }, { ok: true, facts: [] })]);
    expect(k.query.length).toBeLessThanOrEqual(500);
    expect(k.query.slice(0, 492)).toBe("x ".repeat(246));
    expect(k.query.slice(492)).toBe("[card number removed …1111] tail".slice(0, 8));
    expect(k.query).not.toContain("4111 111");
  });
});

describe("cards", () => {
  it("only cards the model read (the result's view), with steps offered and taken", () => {
    const view = JSON.stringify({ ok: true, objection_card: { method: "m", concern: "Too expensive", steps: [{ step: 2, move: "b" }, { step: 3, move: "c" }], taken: [{ step: 1, move: "a" }], approved_answers: [{ buyer_says: "x", answer: "y" }] } });
    const p = playbook({ plays: { too_expensive: { facts: [{ text: "We price by site." }, { text: "Install is free." }] } } });
    const result = { ok: true, objection_recorded: { play: "too_expensive", status: "open", steps_used: [1], attempts: 0 } };
    expect(cardsOf([ok("update_deal_state", {}, result, view), ok("update_deal_state", {}, result, null)], p)).toEqual([
      { play: "too_expensive", own: false, stepsOffered: [2, 3], stepsTaken: [1], approvedAnswers: 1, playFacts: 2 },
    ]);
  });
});

describe("stable counts", () => {
  it("approved answers and play facts found in the stable text", () => {
    const p = playbook({
      objections: [{ objection: "Too pricey", answer: "It pays back in a month." }, { objection: "Other", answer: "Not shown." }],
      plays: { competitor: { facts: [{ text: "We have 24/7 support." }] }, need_to_think: { facts: [{ text: "Hidden fact." }] } },
    });
    const text = `## Approved\n- "Too pricey" -> It pays back in a month.\nThis seller's facts: We have 24/7 support.`;
    expect(stableCounts(p, text)).toEqual({ approvedAnswersInStable: 1, playFactsInStable: 1 });
  });
});

describe("opening source", () => {
  it("playbook question in the language, else the general one; template and continuation", () => {
    const opener = { question: { en: "What do you keep cold?" } };
    expect(openingOf("playbook", opener, "en")).toEqual({ source: "playbook_question", expected: "What do you keep cold?", language: "en" });
    expect(openingOf("playbook", opener, "he")).toMatchObject({ source: "general_question", language: "he" });
    expect(openingOf("playbook", opener, "he").expected).toBeTruthy();
    expect(openingOf("playbook", undefined, "en")).toEqual({ source: "general_question", expected: "What made you get in touch today?", language: "en" });
    expect(openingOf("whatsapp_template", opener, "en")).toEqual({ source: "whatsapp_template", language: "en" });
    expect(openingOf("continuation", opener, "en")).toEqual({ source: "continuing", language: "en" });
  });
});

describe("buildTurnRecord", () => {
  const system = ["STABLE TEXT", "Context with card 4111 1111 1111 1111"] as const;
  const tools = [{ name: "t" }];

  it("a reply: governed, step, parts, model, ms, heavy (masked) and the two texts", () => {
    const b = buildTurnRecord({
      kind: "reply", channel: "chat", version: version(), promptCode: "chat-v2", build: "abc1234", system, tools,
      stage: { ...NO_STAGE_FACTS, playbook: playbook(), fields: {}, objections: [{ play: "need_to_think", words: "w", steps: [1], status: "open", attempts: 1 }], agentMessages: 1 },
      objectionsAtStart: [{ play: "need_to_think", words: "w", steps: [1], status: "open", attempts: 1 }],
      calls: [ok("search_catalog", { query: "s" }, { ok: true }, "{\"ok\":true}"), { name: "reply_figures", input: {}, outcome: "refused", result: { rewritten: true, figures: ["1"] }, view: null }],
      usage: { model: "claude-x-2", inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 1 }, rounds: 3, ms: { total: 9, model: 5, tools: 2 },
    });
    expect(b.record).toMatchObject({
      v: 1, kind: "reply", channel: "chat",
      governed: {
        agentVersionId: "v-1", versionNumber: 3, versionStatus: "draft", promptCode: "chat-v2", build: "abc1234",
        playbookHash: playbookText(version()).hash, stableHash: sha256("STABLE TEXT"), contextHash: sha256(system[1]), toolsHash: toolsHash(tools),
      },
      parts: { opening: null, openObjection: { play: "need_to_think", stepsTaken: [1], attempts: 1 }, cards: [] },
      objection: null, knowledge: [],
      guards: [{ kind: "figures_rewrite", detail: "1" }],
      model: { id: "claude-x-2", effort: "medium", rounds: 3, tokens: { in: 10, out: 5, cacheRead: 3, cacheWrite: 1 } },
      ms: { total: 9, model: 5, tools: 2 },
    });
    expect(b.record.step?.paused).toBe(true);
    expect(b.heavy!.context).not.toContain("4111 1111 1111 1111");
    expect(b.heavy!.results).toEqual([{ sequence: 1, name: "search_catalog", view: { ok: true } }, { sequence: 2, name: "reply_figures", view: null }]);
    expect(b.texts.map((t) => t.kind)).toEqual(["playbook", "instructions"]);
    expect(b.texts[1]).toEqual({ hash: sha256("STABLE TEXT"), kind: "instructions", body: "STABLE TEXT" });
  });

  it("heavy masks card numbers in every string of a tool view; the call's stored result is not changed", () => {
    const card = "4111 1111 1111 1111";
    const result = { ok: true, items: [{ note: `paid with ${card}` }] };
    const view = JSON.stringify({ ok: true, items: [{ note: `paid with ${card}`, n: 4111111111111111 }], said: [card], nested: { deep: { text: `card ${card}.` } } });
    const call = ok("search_catalog", { query: card }, result, view);
    const b = buildTurnRecord({ kind: "reply", channel: "chat", version: version(), promptCode: "chat-v2", build: "dev", system, tools, calls: [call] });
    const v = b.heavy!.results[0].view as { items: { note: string; n: number }[]; said: string[]; nested: { deep: { text: string } } };
    expect(JSON.stringify(v)).not.toContain(card);
    expect(v.items[0].note).toMatch(/^paid with /);
    expect(v.said[0]).toBe("[card number removed …1111]");
    expect(v.nested.deep.text).toMatch(/^card .*\.$/);
    // Numbers (not strings) and keys are left as they are.
    expect(v.items[0].n).toBe(4111111111111111);
    // The input: the call's result and its view string (what the model read) are unchanged.
    expect(call.result).toEqual({ ok: true, items: [{ note: `paid with ${card}` }] });
    expect(call.view).toBe(view);
  });

  it("a fixed reply: no model, no heavy, empty stable hash", () => {
    const b = buildTurnRecord({ kind: "fixed", channel: "chat", version: version(), promptCode: "fixed", build: "dev", flags: { fixedReply: "card_number" } });
    expect(b.record).toMatchObject({ kind: "fixed", step: null, governed: { stableHash: "", contextHash: null, toolsHash: "" }, guards: [{ kind: "fixed_reply", code: "card_number" }], model: { rounds: 0, tokens: null } });
    expect(b.heavy).toBeNull();
    expect(b.texts.map((t) => t.kind)).toEqual(["playbook"]);
  });

  it("a failed turn names the error; a call's instructions are its stable text, with no heavy", () => {
    expect(buildTurnRecord({ kind: "failed", channel: "chat", version: version(), promptCode: "chat-v2", build: "dev", system, tools, error: "EmptyReplyError" }).record.error).toBe("EmptyReplyError");
    const c = buildTurnRecord({ kind: "reply", channel: "call", version: version(), promptCode: "voice-lean", build: "dev", instructions: "CALL INSTRUCTIONS" });
    expect(c.record.governed).toMatchObject({ stableHash: sha256("CALL INSTRUCTIONS"), contextHash: null });
    expect(c.heavy).toBeNull();
  });

  it("an opener carries its opening", () => {
    const b = buildTurnRecord({ kind: "opener", channel: "chat", version: version(), promptCode: "opener", build: "dev", opening: { source: "playbook_question", expected: "Q?", language: "en" } });
    expect(b.record.parts.opening).toEqual({ source: "playbook_question", expected: "Q?", language: "en" });
  });
});
