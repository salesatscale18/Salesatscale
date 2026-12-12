/**
 * The trace view-model (lib/trace/view.ts): the collapsed line per reply, part by part, and the opened view for
 * account users and for platform staff. The view-model is what is sent to the browser, so the checks on what an
 * account user may not see are made on its serialized JSON.
 */
import { describe, expect, it } from "vitest";
import { t } from "@/lib/i18n";
import { TURN_RECORD_V, type TurnRecord } from "@/lib/trace/types";
import { basisLabel, heavyNote, heavyStateOf, playName, turnDetail, turnLine, usdMicrosText, type TurnDetailContext } from "@/lib/trace/view";

const HASH = "a".repeat(64);
const CTX_HASH = "c".repeat(64);

function rec(over: Partial<TurnRecord> = {}): TurnRecord {
  return {
    v: TURN_RECORD_V, kind: "reply", channel: "chat",
    governed: { agentVersionId: "11111111-1111-4111-8111-111111111111", versionNumber: 3, versionStatus: "live", playbookHash: HASH, promptCode: "chat-v2", build: "abc1234", stableHash: "b".repeat(64), contextHash: CTX_HASH, toolsHash: "d".repeat(64) },
    step: null,
    parts: { opening: null, openObjection: null, cards: [], approvedAnswersInStable: 2, playFactsInStable: 1 },
    objection: null, knowledge: [], guards: [],
    model: { id: "claude-sonnet-5-5", effort: "medium", rounds: 2, tokens: { in: 1200, out: 80, cacheRead: 9000, cacheWrite: 0 } },
    ms: { total: 2400, model: 2100, tools: 300 },
    ...over,
  };
}

const step = { id: "understand", kind: "understand", number: 2, label: "2 Understand", paused: false, pricesAllowed: false, missingForQuote: ["Number of sites", "Business type"] };
const objection = { play: "too_expensive", step: 2, attempt: true, status: "open", stepsUsed: [1, 2], attempts: 1, repeatSave: false };
const knowledge = [{ query: "sensor warranty", facts: [{ id: "22222222-2222-4222-8222-222222222222", sourceId: "33333333-3333-4333-8333-333333333333", locator: "p.5", label: "Terms" }] }];
const figures = { kind: "figures_rewrite" as const, rule: "Figure check", detail: "₪12,345" };
const refused = { kind: "tool_refused" as const, tool: "create_quote", rule: "Missing details: number of sites" };

describe("turnLine: one quiet line, empty parts left out", () => {
  it("nothing to say: an empty line", () => {
    expect(turnLine(rec(), t)).toEqual({ text: "", parts: [] });
  });

  it("the step: number and title (the label's number is not repeated); a call says the step the agent was told", () => {
    expect(turnLine(rec({ step }), t).text).toBe("Step 2 · Understand");
    expect(turnLine(rec({ step, channel: "call" }), t).text).toBe("Told step 2 · Understand");
    expect(turnLine(rec({ step: { ...step, label: "Discover" } }), t).text).toBe("Step 2 · Discover");
  });

  it("the objection: its name only (no prefix, no basis suffix: the panel carries the label)", () => {
    const line = turnLine(rec({ objection }), t);
    expect(line).toEqual({ text: "Too expensive", parts: [{ text: "Too expensive" }] });
    expect(turnLine(rec({ objection: { ...objection, play: "need_to_think", step: null } }), t).text).toBe("\"I need to think\" or \"I'll ask my partner\"");
  });

  it("facts from knowledge lookups: 1 fact, n facts, none found", () => {
    expect(turnLine(rec({ knowledge }), t).text).toBe("1 fact");
    expect(turnLine(rec({ knowledge: [...knowledge, { query: "x", facts: [knowledge[0].facts[0], knowledge[0].facts[0]] }] }), t).text).toBe("3 facts");
    expect(turnLine(rec({ knowledge: [{ query: "x", facts: [] }] }), t).text).toBe("No facts found");
  });

  it("guards: short words, each once", () => {
    expect(turnLine(rec({ guards: [figures] }), t).text).toBe("price corrected");
    expect(turnLine(rec({ guards: [refused, refused, figures, { kind: "model_retry" }, { kind: "empty_retry" }] }), t).text).toBe("tool refused, price corrected, retried");
  });

  it("an opener says where its question came from", () => {
    const op = (source: NonNullable<TurnRecord["parts"]["opening"]>["source"]) => turnLine(rec({ kind: "opener", parts: { ...rec().parts, opening: { source } } }), t).text;
    expect(op("playbook_question")).toBe("Opening: playbook question");
    expect(op("general_question")).toBe("Opening: default question");
    expect(op("whatsapp_template")).toBe("Opening: WhatsApp template");
    expect(op("continuing")).toBe("Opening: continuation");
    expect(op("none")).toBe("");
  });

  it("all parts in order: step · objection name · counts · guard word; a failed reply says so first", () => {
    expect(turnLine(rec({ step, objection, knowledge, guards: [figures] }), t).text).toBe("Step 2 · Understand · Too expensive · 1 fact · price corrected");
    expect(turnLine(rec({ kind: "failed", step }), t).text).toBe("Reply failed · Step 2 · Understand");
  });

  it("never shows ids, hashes, model or tool names, or a basis suffix", () => {
    const text = JSON.stringify(turnLine(rec({ step, objection, knowledge, guards: [refused, figures] }), t));
    for (const bad of [HASH, "claude-sonnet", "create_quote", "too_expensive", knowledge[0].facts[0].id, "understand\"", "agent reported", "Objection:"]) expect(text).not.toContain(bad);
  });
});

const full = () => rec({
  step, objection, knowledge, guards: [refused, figures],
  parts: {
    opening: null, openObjection: { play: "too_expensive", stepsTaken: [1], attempts: 1 },
    cards: [{ play: "too_expensive", own: true, stepsOffered: [1, 2, 3], stepsTaken: [1], approvedAnswers: 2, playFacts: 1 }],
    approvedAnswersInStable: 2, playFactsInStable: 1,
  },
});
const links = { fact: (id: string) => `/app/acme/setup/knowledge?panel=${id}`, source: (id: string) => `/app/acme/setup/sources/${id}` };
const facts = { [knowledge[0].facts[0].id]: { statement: "Sensors come with a 24-month warranty.", sourceTitle: "Terms of sale" } };
const heavy = { context: "## Deal so far\nbusiness_type: Restaurant", results: [{ sequence: 1, name: "lookup_knowledge", view: { facts: [{ id: "f", text: "Sensors come with a 24-month warranty." }] } }] };
const platformCtx: TurnDetailContext = { platform: true, facts, links, playbookEditedSince: true, costMicros: 12_345, heavy, heavyState: "held", keptDays: 90, rawTools: ["lookup_knowledge", "create_quote"] };

describe("turnDetail for account users: the plain view", () => {
  const view = turnDetail(full(), { platform: false, facts, links, playbookEditedSince: true, costMicros: 12_345, heavy, heavyState: "held", keptDays: 90, rawTools: ["create_quote"] }, t, (n) => (n === "create_quote" ? "Quote created" : "Tool used"));
  const json = JSON.stringify(view);
  const section = (k: string) => view.sections.find((s) => s.key === k);
  const rows = (k: string) => section(k)!.rows.map((r) => [r.label, r.value, ...(r.note ? [r.note] : []), ...(r.reported ? ["reported"] : [])]);

  it("a busy reply: at most four sections, about eight rows, in order; no platform fields at all", () => {
    expect(view.sections.map((s) => s.key)).toEqual(["did", "guards", "sources", "parts"]);
    // Two checks, two parts rows and a lookup header here; the scripted busy reply (integration) is about 8.
    expect(view.sections.reduce((n, s) => n + s.rows.length, 0)).toBe(11);
    expect(view).not.toHaveProperty("instructions");
    expect(view).not.toHaveProperty("read");
    for (const bad of [HASH, CTX_HASH, "b".repeat(12), "claude-sonnet", "chat-v2", "abc1234", "create_quote", "lookup_knowledge", "too_expensive", "business_type", "Deal so far", "$0.0123", "1,200", "understand\"", "tool_refused", "figures_rewrite", "agent reported", "₪12,345"]) {
      expect(json, bad).not.toContain(bad);
    }
    // Ids appear only inside the links' addresses, never in shown text.
    const shown = JSON.stringify(view.sections.map((s) => s.rows.map(({ href: _h, source, ...r }) => ({ ...r, source: source?.label }))));
    expect(shown).not.toContain(knowledge[0].facts[0].id);
    expect(shown).not.toContain(knowledge[0].facts[0].sourceId!);
  });

  it("what it did: the step's rows, then the objection under one reported label (once, with its explanation)", () => {
    expect(rows("did")).toEqual([
      ["Step", "2 · Understand"],
      ["Still missing for the quote", "Number of sites, Business type"],
      ["", "Prices not allowed yet"],
      ["Objection", "Too expensive · open", "reported"],
      ["", "Answered steps 1 and 2", "reported"],
    ]);
    expect(section("did")!.reported).toEqual({ label: "Reported by the agent", info: "The agent said this about its own reply. It isn't checked." });
    expect(json.split("Reported by the agent").length - 1).toBe(1);
    // Rows that restate the line or the open objection are gone.
    for (const gone of ["Step used", "Open when the reply started", "Answered it", "Prices allowed"]) expect(json).not.toContain(gone);
  });

  it("answered: a sentence for one step and for several; not answered yet; prices allowed leaves no row; paused only without an objection", () => {
    const did = (r: TurnRecord) => turnDetail(r, { platform: false }, t).sections.find((s) => s.key === "did")!.rows.map((x) => x.value);
    expect(did(rec({ objection: { ...objection, stepsUsed: [1] } }))).toEqual(["Too expensive · open", "Answered step 1"]);
    expect(did(rec({ objection: { ...objection, stepsUsed: [1, 2, 3] } }))).toContain("Answered steps 1, 2 and 3");
    expect(did(rec({ objection: { ...objection, stepsUsed: [], step: 1, attempt: false, status: "settled" } }))).toEqual(["Too expensive · settled", "Not answered yet"]);
    expect(did(rec({ objection: { ...objection, stepsUsed: [], step: 3, attempt: true } }))).toContain("Answered step 3");
    expect(did(rec({ channel: "call", step: { ...step, variant: "recommend_off", paused: true, missingForQuote: [], pricesAllowed: true } }))).toEqual(["2 · Understand", "Without a recommendation step", "For an open objection"]);
    expect(did(rec({ step: { ...step, paused: true }, objection }))).not.toContain("For an open objection");
    // No objection: no reported label.
    expect(turnDetail(rec({ step }), { platform: false }, t).sections[0].reported).toBeUndefined();
  });

  it("checks: the price case reads as its title with the explanation under it; other guards in plain words with the rule", () => {
    expect(rows("guards")).toEqual([
      ["", "Quote created: refused", "Rule: Missing details: number of sites"],
      ["", "Price fixed by a check", "A price in the reply did not match the quote, so the reply was rewritten"],
    ]);
    const all = turnDetail(rec({ guards: [{ kind: "fixed_reply", code: "opt_out" }, { kind: "fixed_reply", code: "weird" }, { kind: "voice", code: "price_cut", detail: "3" }, { kind: "max_rounds" }] }), { platform: false }, t);
    expect(all.sections.find((x) => x.key === "guards")!.rows.map((r) => r.value)).toEqual([
      "A fixed reply was sent: the buyer asked to stop", "A fixed reply was sent", "A spoken line was adjusted by a check", "The agent used too many steps, so it stopped and replied",
    ]);
    expect(JSON.stringify(all)).not.toContain("price_cut");
    expect(turnDetail(rec({ step, parts: { ...rec().parts, approvedAnswersInStable: 0, playFactsInStable: 0 } }), { platform: false }, t).sections.map((x) => x.key)).toEqual(["did"]);
  });

  it("sources: the query in grey, the fact as plain text, the source's name as its link with the locator after it; removed facts say so", () => {
    expect(section("sources")!.rows).toEqual([
      { label: "", value: "Looked up \"sensor warranty\"", tone: "muted" },
      { label: "", value: "Sensors come with a 24-month warranty.", source: { label: "Terms", href: `/app/acme/setup/sources/${knowledge[0].facts[0].sourceId}`, locator: "p.5" } },
    ]);
    // A fact added by hand (no source page): its name links to the fact in Knowledge.
    const hand = turnDetail(rec({ knowledge: [{ query: "q", facts: [{ ...knowledge[0].facts[0], sourceId: null }] }] }), { platform: false, facts, links }, t).sections.find((x) => x.key === "sources")!;
    expect(hand.rows[1].source).toEqual({ label: "Terms", href: `/app/acme/setup/knowledge?panel=${knowledge[0].facts[0].id}`, locator: "p.5" });
    const gone = turnDetail(rec({ knowledge }), { platform: false, facts: {}, links }, t).sections.find((x) => x.key === "sources")!;
    expect(gone.rows[1]).toMatchObject({ value: "Removed from Knowledge", tone: "muted", source: { label: "Terms", locator: "p.5" } });
    const none = turnDetail(rec({ knowledge: [{ query: "x", facts: [] }] }), { platform: false }, t).sections.find((x) => x.key === "sources")!;
    expect(none.rows[1]).toMatchObject({ value: "Nothing found", tone: "muted" });
  });

  it("playbook parts: \"Card: Too expensive · your own card\", steps as one short sentence, counts with the right noun; zero values hidden", () => {
    expect(rows("parts")).toEqual([
      ["Card", "Too expensive · your own card", "Offered steps 1, 2 and 3; already took step 1. 2 approved answers, 1 play fact"],
      ["In its instructions", "2 approved answers, 1 play fact"],
    ]);
    const zero = rec({ parts: { ...rec().parts, approvedAnswersInStable: 0, playFactsInStable: 0, cards: [{ play: "too_expensive", own: false, stepsOffered: [2], stepsTaken: [], approvedAnswers: 0, playFacts: 0 }] } });
    const z = turnDetail(zero, { platform: false }, t).sections.find((x) => x.key === "parts")!;
    expect(z.rows).toEqual([{ label: "Card", value: "Too expensive · default", note: "Offered step 2." }]);
    expect(JSON.stringify(z)).not.toMatch(/\b0 (approved|play)/);
    const op = turnDetail(rec({ kind: "opener", governed: { ...rec().governed, stableHash: "" }, parts: { ...rec().parts, opening: { source: "playbook_question", expected: "What do you keep cold?" } } }), { platform: false }, t);
    expect(op.sections.find((x) => x.key === "parts")!.rows).toEqual([{ label: "Opening", value: "playbook question", note: "Question: \"What do you keep cold?\"" }]);
    expect(op.version).toBe("Version 3 · live · the opening message, from a template");
  });

  it("the version: one grey line; \"playbook edited since\" only when it was", () => {
    expect(view.version).toBe("Version 3 · live · playbook edited since");
    expect(turnDetail(rec(), { platform: false, playbookEditedSince: false }, t).version).toBe("Version 3 · live");
    expect(turnDetail(rec(), { platform: false, playbookEditedSince: null }, t).version).toBe("Version 3 · live");
    expect(turnDetail(rec({ governed: { ...rec().governed, versionNumber: null, versionStatus: null } }), { platform: false }, t).version).toBe("Version not recorded");
    expect(JSON.stringify(turnDetail(rec(), { platform: false, playbookEditedSince: false }, t))).not.toContain("Not edited since");
  });

  it("sections with nothing in them are left out", () => {
    expect(turnDetail(rec({ governed: { ...rec().governed, stableHash: "" } }), { platform: false }, t).sections).toEqual([]);
  });
});

describe("turnDetail for platform staff: the technical layer too", () => {
  const view = turnDetail(full(), platformCtx, t, (n) => (n === "create_quote" ? "Quote created" : "Tool used"));
  const tech = view.sections.find((s) => s.key === "technical")!;
  const val = (label: string) => tech.rows.find((r) => r.label === label);

  it("model, effort, rounds, tokens, cost (inferred), timings, prompt, build, hashes, step id, raw tool names", () => {
    expect(view.sections.map((s) => s.key)).toEqual(["did", "guards", "sources", "parts", "technical"]);
    expect(val("Model")).toEqual({ label: "Model", value: "claude-sonnet-5-5", code: true });
    expect(val("Effort")!.value).toBe("medium");
    expect(val("Model rounds")!.value).toBe("2");
    expect(val("Tokens")!.value).toBe("in 1,200 · out 80 · cache read 9,000 · cache write 0");
    expect(val("Cost")).toEqual({ label: "Cost", value: "$0.0123", basis: "inferred" });
    expect(val("Timings")!.value).toBe("2,400 ms total · model 2,100 ms · tools 300 ms");
    expect(val("Prompt")!.value).toBe("chat-v2 · reply · chat");
    expect(val("Build")!.value).toBe("abc1234");
    expect(val("Hashes")!.value).toBe(`playbook ${"a".repeat(12)} · stable ${"b".repeat(12)} · context ${"c".repeat(12)} · tools ${"d".repeat(12)}`);
    expect(val("Step id")!.value).toBe("understand · understand");
    expect(val("Tools")!.value).toBe("lookup_knowledge, create_quote");
    // Guards keep their plain words and add the code for staff.
    expect(view.sections.find((s) => s.key === "guards")!.rows[0].note).toBe("Rule: Missing details: number of sites · tool_refused · create_quote");
    expect(view.sections.find((s) => s.key === "guards")!.rows[1].note).toBe("A price in the reply did not match the quote, so the reply was rewritten · Prices: ₪12,345 · figures_rewrite");
  });

  it("the instructions can be loaded; what the agent read while kept", () => {
    expect(view.instructions).toBe(true);
    expect(view.read).toEqual({
      state: "held", note: "Kept for 90 days after the reply.", context: heavy.context,
      results: [{ name: "lookup_knowledge", view: JSON.stringify(heavy.results[0].view, null, 2) }],
    });
  });

  it("removed, deleted, not recorded: no text, a note", () => {
    for (const [state, keptDays, note] of [["expired", 30, "Removed after 30 days."], ["deleted", null, "Deleted."], ["not_recorded", 90, "Not recorded for this reply."]] as const) {
      const v = turnDetail(full(), { ...platformCtx, heavy: null, heavyState: state, keptDays }, t);
      expect(v.read).toEqual({ state, note });
    }
    expect(turnDetail(full(), { ...platformCtx, keptDays: 0 }, t).read!.note).toBe("Kept until deleted.");
  });

  it("no tokens, no price, no timings, an error; no instructions without a stable text", () => {
    const v = turnDetail(rec({ kind: "failed", error: "EmptyReplyError", ms: null, model: { id: "gpt-realtime-x", rounds: 0, tokens: null }, governed: { ...rec().governed, stableHash: "" } }), { platform: true, costMicros: null }, t);
    const rows = v.sections.find((s) => s.key === "technical")!.rows;
    expect(rows.find((r) => r.label === "Tokens")).toMatchObject({ value: "Not recorded", tone: "muted" });
    expect(rows.find((r) => r.label === "Cost")).toEqual({ label: "Cost", value: "No price for this model" });
    expect(rows.find((r) => r.label === "Timings")).toMatchObject({ value: "Not recorded" });
    expect(rows.find((r) => r.label === "Error")).toMatchObject({ value: "EmptyReplyError", tone: "warn" });
    expect(v.instructions).toBe(false);
    expect(v.read).toEqual({ state: "not_recorded", note: "Not recorded for this reply." });
  });
});

describe("helpers", () => {
  it("heavyStateOf: held; never kept (no context); deleted (period cleared or until deleted); expired", () => {
    const r = rec();
    expect(heavyStateOf({ heavyHeld: true, heavyKeepDays: 90 }, r)).toBe("held");
    expect(heavyStateOf({ heavyHeld: false, heavyKeepDays: 90 }, rec({ governed: { ...r.governed, contextHash: null } }))).toBe("not_recorded");
    expect(heavyStateOf({ heavyHeld: false, heavyKeepDays: null }, r)).toBe("deleted");
    expect(heavyStateOf({ heavyHeld: false, heavyKeepDays: 0 }, r)).toBe("deleted");
    expect(heavyStateOf({ heavyHeld: false, heavyKeepDays: 30 }, r)).toBe("expired");
  });

  it("basis labels: none for recorded", () => {
    expect(basisLabel("recorded", t)).toBeUndefined();
    expect(basisLabel("agent_reported", t)).toBe("reported by the agent");
    expect(basisLabel("inferred", t)).toBe("inferred");
  });

  it("play names, notes, money", () => {
    expect(playName("too_expensive", t)).toBe("Too expensive");
    expect(playName("need", t)).toBe("Finding the real need");
    expect(playName("nope", t)).toBe("Other objection");
    expect(playName(null, t)).toBe("Other objection");
    expect(heavyNote("held", 365, t)).toBe("Kept for 365 days after the reply.");
    expect(usdMicrosText(1_234_567)).toBe("$1.2346");
  });
});
