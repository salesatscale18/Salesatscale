/**
 * Setup map M1: the pure view model (lib/agent/setup-map.ts setupMapView) and the stub provider's pure part
 * (lib/agent/setup-map-pieces.ts piecesFromSuggestions). No database, no model.
 *
 * - The default playbook with no analysis: both tabs, every piece Yours or Standard, no evidence, no pill, no counts.
 * - An edited playbook: own step name and goal, a moved question, an extra question, own params, an own objection
 *   card with an offer move, an own settings text, own objections, exceptions and never-do rules.
 * - A draft with waiting suggestions: New rows in their places, counts and pills, evidence counts and units, the
 *   bulk rule, what goes elsewhere.
 * - The status rule per piece type; a step seen in the calls the flow does not have; an unclear ending; URL state.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { flowView } from "@/lib/agent/flow-view";
import { flowViewParam, mapState, rowsShown, setupMapView, type MapCard, type MapRow, type SetupMapView } from "@/lib/agent/setup-map";
import { piecesFromSuggestions } from "@/lib/agent/setup-map-pieces";
import type { AnalysisPieces } from "@/lib/agent/setup-map-types";
import type { Suggestion } from "@/lib/pipeline/service";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";

const pb = (patch: Record<string, unknown> = {}) => ({ ...defaultPlaybook("Polar", 1000), ...patch }) as Playbook & Record<string, unknown>;

const cardOf = (v: SetupMapView, id: string): MapCard => v.tabs.flatMap((x) => x.cards).find((c) => c.id === id)!;
const rows = (c: MapCard, section?: string): MapRow[] => c.sections.filter((s) => !section || s.id === section).flatMap((s) => s.rows);
const allRows = (v: SetupMapView) => v.tabs.flatMap((x) => x.cards).flatMap((c) => rows(c));

describe("setupMapView: the default playbook, no analysis", () => {
  const v = setupMapView(pb(), null, { knowledge: 4 });

  it("the conversation: one card per step in order, 'How it ends' last; At any time: the four cards", () => {
    expect(v.tabs.map((x) => x.id)).toEqual(["conversation", "any"]);
    const conv = v.tabs[0]!.cards;
    expect(conv.map((c) => c.id)).toEqual([...SALES_STAGE_IDS, "ending"]);
    expect(conv.map((c) => c.number)).toEqual([1, 2, 3, 4, 5, 6, null]);
    expect(conv.map((c) => c.name)).toEqual(["Open", "Understand", "Recommend", "Quote and close", "Order form", "After", "How it ends"]);
    expect(conv.every((c) => c.kind === null && c.seen === null && !c.dashed && !c.off)).toBe(true);
    expect(v.tabs[1]!.cards.map((c) => c.name)).toEqual(["Objections", "Prices and offers", "Rules", "How the agent writes"]);
    expect(v.knowledgeLine).toBe("Facts the agent may say: Knowledge (4)");
  });

  it("no analysis: the summary, no counts, no pill, the key shows Yours and Standard, nothing New, no evidence", () => {
    expect(v.analysis).toBe(false);
    expect(v.summary).toBe("Your conversation. Nothing from your sources yet.");
    expect(v.tabs.map((x) => x.count)).toEqual([null, null]);
    expect(v.tabs.flatMap((x) => x.cards).every((c) => c.pill === null)).toBe(true);
    expect(v.key.map((k) => k.status)).toEqual(["yours", "standard"]);
    expect(v.toReview).toBe(0);
    expect(v.bulk).toBe(0);
    expect(allRows(v).every((r) => r.status !== "new" && r.evidence === null)).toBe(true);
    // A new company has written nothing: every piece is Standard (objections and never-do start empty).
    expect(allRows(v).filter((r) => r.status === "yours")).toEqual([]);
  });

  it("every step has the same four sections in order", () => {
    for (const id of SALES_STAGE_IDS) {
      expect(cardOf(v, id).sections.map((s) => s.title)).toEqual(["Goal", "Questions", "What the agent says", "Ends when"]);
    }
  });

  it("Goal: the platform goal, Standard; Open's with the lock and 'Set by the platform', and no action", () => {
    const open = rows(cardOf(v, "open"), "goal")[0]!;
    expect(open).toMatchObject({ status: "standard", locked: true, info: "Set by the platform", actions: [] });
    const u = rows(cardOf(v, "understand"), "goal")[0]!;
    expect(u).toMatchObject({ text: "Find out what decides which products and how many.", status: "standard", actions: ["edit"] });
    expect(u.locked).toBeUndefined();
  });

  it("Questions: the seeded questions are Standard, one list with a tag each; a step with none says so", () => {
    const u = rows(cardOf(v, "understand"), "questions");
    expect(u.map((r) => [r.text, r.status, r.tag])).toEqual([["Business type", "standard", "quote"], ["Number of sites", "standard", "quote"]]);
    expect(u[0]!.actions).toEqual(["edit", "menu"]);
    const form = rows(cardOf(v, "order_form"), "questions");
    expect(form.map((r) => [r.text, r.status, r.tag])).toEqual([["Decision maker", "standard", "form"]]);
    const quote = cardOf(v, "quote_close").sections.find((s) => s.id === "questions")!;
    expect(quote.rows).toEqual([]);
    expect(quote.empty).toBe("This step asks no questions.");
  });

  it("What the agent says: the opener, the cards (open their page), the price text; nothing for Order form and After", () => {
    expect(rows(cardOf(v, "open"), "says").map((r) => [r.text, r.status])).toEqual([["The platform's greeting and one easy question.", "standard"]]);
    expect(rows(cardOf(v, "understand"), "says").map((r) => [r.text, r.status, r.actions, r.link])).toEqual([
      ["Finding the real need", "standard", ["open_page"], { to: "plays", play: "need" }],
      ["Fitting the solution", "standard", ["open_page"], { to: "plays", play: "fit" }],
    ]);
    expect(rows(cardOf(v, "recommend"), "says").map((r) => r.text)).toEqual(["Fitting the solution"]);
    expect(rows(cardOf(v, "quote_close"), "says")[0]).toMatchObject({ status: "standard", info: "How the agent presents the price", actions: ["edit"] });
    expect(rows(cardOf(v, "order_form"), "says")).toEqual([]);
    expect(rows(cardOf(v, "after"), "says")).toEqual([]);
  });

  it("Ends when: the app's sentence from flow-view; Standard; editable only where numbers or a switch stand behind it", () => {
    const fv = flowView(pb());
    for (const id of ["open", "understand", "recommend", "quote_close", "order_form"] as const) {
      expect(rows(cardOf(v, id), "ends")[0]!.text).toBe(fv.steps.find((s) => s.id === id)!.doneWhen);
    }
    expect(rows(cardOf(v, "after"), "ends")[0]!.text).toBe("The last step: the agent answers questions until the order is paid.");
    expect(rows(cardOf(v, "understand"), "ends")[0]).toMatchObject({ status: "standard", actions: ["edit"] });
    expect(rows(cardOf(v, "recommend"), "ends")[0]).toMatchObject({ status: "standard", locked: true, actions: [] });
  });

  it("How it ends: 'Order on the call', Standard with the lock", () => {
    expect(rows(cardOf(v, "ending"))).toEqual([expect.objectContaining({ text: "Order on the call", status: "standard", locked: true, actions: [] })]);
  });

  it("At any time: offers, prices, limits, the platform rules and how it writes, all Standard", () => {
    expect(rows(cardOf(v, "objections"))).toEqual([]);
    const prices = cardOf(v, "prices");
    expect(rows(prices, "offers").every((r) => r.status === "standard")).toBe(true);
    expect(rows(prices, "prices").map((r) => [r.text, r.status])).toEqual([["Prices and quote · 4 settings", "standard"]]);
    const rules = cardOf(v, "rules");
    expect(rules.sections.map((s) => s.title)).toEqual(["Limits", "Never do"]);
    expect(rows(rules, "limits").map((r) => [r.text, r.status])).toEqual([
      ["Offer a call when", "standard"], ["Hand over to a person when", "standard"], ["A person or a callback", "standard"],
    ]);
    expect(rows(rules, "limits")[2]!.second).toBe("Calls are with a member of our team");
    expect(rows(rules, "never")).toEqual([expect.objectContaining({ status: "standard", locked: true, actions: [] })]);
    const writes = cardOf(v, "writes");
    expect(rows(writes).map((r) => [r.text, r.status])).toEqual([[pb().tone, "standard"], ["Questions in one message", "standard"]]);
    expect(rows(writes, "settings")[0]!.second).toBe("One at a time");
  });
});

describe("setupMapView: an edited playbook", () => {
  const p = pb({
    stages: { understand: { title: "Site survey", goal: "Learn the roof and the bill.", questions: ["What is the roof made of?"] } },
    flow: { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "understand" ? { params: { questionsWhenNothingMissing: 2 } } : {}) })) },
    fields: [
      { key: "business_type", label: "Business type", stage: "before_quote" },
      { key: "sites", label: "Number of sites", stage: "before_quote", hint: "Whole number" },
      { key: "roof", label: "Roof size", stage: "before_quote", example: "How big is the roof?", step: "recommend" },
      { key: "decision_maker", label: "Decision maker", stage: "before_order_form" },
    ],
    objections: [{ objection: "Too expensive", answer: "It pays back in four years." }],
    plays: { price: { own: true, when: "The buyer says it costs too much.", do: ["Agree it is an investment.", "Make the offer the offer check returns (check_offer), one offer at a time."], example: "I hear you.", notThis: "No." } },
    neverDo: ["Promise a date."],
    exceptions: [{ id: "x1", text: "Free survey for schools", approvedAt: "2026-12-01T00:00:00.000Z" }],
    handOffWhen: "The buyer asks for the owner.",
    tone: "Warm and short.",
    callRole: "our engineer",
    settings: { questions_per_message: "custom" },
    settingTexts: { questions_per_message: "Two short questions at most." },
    quotePresentation: { order: "items_then_totals", guidance: "Say the monthly price first." },
  });
  const v = setupMapView(p, null);

  it("own step name: the name with the platform kind beside it; own goal: Yours", () => {
    const u = cardOf(v, "understand");
    expect([u.name, u.kind]).toEqual(["Site survey", "Understand"]);
    expect(rows(u, "goal")[0]).toMatchObject({ text: "Learn the roof and the bill.", status: "yours" });
  });

  it("a moved question shows in its step, Yours; an extra question is 'To understand'", () => {
    expect(rows(cardOf(v, "understand"), "questions").map((r) => [r.text, r.status, r.tag])).toEqual([
      ["Business type", "standard", "quote"], ["Number of sites", "standard", "quote"], ["What is the roof made of?", "yours", "understand"],
    ]);
    expect(rows(cardOf(v, "recommend"), "questions").map((r) => [r.text, r.second, r.status, r.tag])).toEqual([["Roof size", "How big is the roof?", "yours", "quote"]]);
  });

  it("own params: 'Ends when' is the app's sentence for them, Yours", () => {
    const e = rows(cardOf(v, "understand"), "ends")[0]!;
    expect(e.text).toBe(flowView(p).steps.find((s) => s.id === "understand")!.doneWhen);
    expect(e.text).toContain("after 2 questions");
    expect(e.status).toBe("yours");
  });

  it("own price text is Yours; the own objection card (with its offer move) is not a map row: objections are the company's answers (G16)", () => {
    expect(rows(cardOf(v, "quote_close"), "says")[0]).toMatchObject({ text: "Say the monthly price first.", status: "yours" });
    expect(rows(cardOf(v, "objections")).map((r) => [r.text, r.second, r.status])).toEqual([["Too expensive", "Answer: It pays back in four years.", "yours"]]);
  });

  it("limits, exceptions, never-do rules, tone and an own settings text are Yours; the platform rule stays Standard", () => {
    const rules = cardOf(v, "rules");
    expect(rows(rules, "limits").map((r) => [r.text, r.status])).toEqual([
      ["Offer a call when", "standard"], ["Hand over to a person when", "yours"], ["Free survey for schools", "yours"], ["A person or a callback", "yours"],
    ]);
    expect(rows(rules, "never").map((r) => [r.text, r.status])).toEqual([["Promise a date.", "yours"], [expect.any(String), "standard"]]);
    const writes = cardOf(v, "writes");
    expect(rows(writes).map((r) => [r.text, r.second ?? null, r.status])).toEqual([["Warm and short.", null, "yours"], ["Questions in one message", "Two short questions at most.", "yours"]]);
  });

  it("a step that is off: no number, marked off, still on the map", () => {
    const off = setupMapView(pb({ flow: { v: 1, steps: SALES_STAGE_IDS.map((id) => ({ id, kind: id, ...(id === "recommend" ? { on: false } : {}) })) } }), null);
    const r = cardOf(off, "recommend");
    expect([r.number, r.off]).toEqual([null, true]);
    expect(cardOf(off, "quote_close").number).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Waiting suggestions (the stub provider's pure part)
// ---------------------------------------------------------------------------

const CALL_A = "11111111-1111-4111-8111-111111111111";
const CALL_B = "22222222-2222-4222-8222-222222222222";
const DOC = "33333333-3333-4333-8333-333333333333";
const links = new Map([
  [`${CALL_A}|01:57`, { kind: "call", title: "Call with Kessler", href: "/app/x/setup/sources/a#l-3" }],
  [`${CALL_B}|04:10`, { kind: "call", title: "Call with Rami", href: "/app/x/setup/sources/b#l-9" }],
  [`${DOC}|Prices`, { kind: "file", title: "Price list", href: "/app/x/setup/sources/c#s-1" }],
]);
const ev = (...which: ("a" | "b" | "d")[]) => which.map((w) => (w === "a" ? { sourceId: CALL_A, locator: "01:57", quote: "How many roofs?" } : w === "b" ? { sourceId: CALL_B, locator: "04:10", quote: "Roofs, two." } : { sourceId: DOC, locator: "Prices", quote: "10% for schools" }));
let n = 0;
const sug = (payload: Record<string, unknown>, evidence: ReturnType<typeof ev>, status = "suggested"): Suggestion =>
  ({ id: `s${++n}`, kind: payload.kind, payload, evidence, status, inDraft: false }) as unknown as Suggestion;

const items: Suggestion[] = [
  sug({ kind: "discovery_question", label: "Number of roofs", question: "How many roofs do you have?", questionHe: "", askedInCalls: 2, stage: "before_quote" }, ev("a", "b")),
  sug({ kind: "field", key: "budget", label: "Budget", labelHe: "", stage: "optional", example: "What budget do you have in mind?", exampleHe: "", askedInCalls: 1 }, ev("a")),
  sug({ kind: "objection", objection: "We already have a supplier", objectionHe: "", answer: "Compare one site.", answerHe: "", outcome: "" }, ev("b")),
  sug({ kind: "limit", rule: "Up to 10% for schools", ruleHe: "", maxDiscountPercent: 10, setting: "discount" }, ev("d")),
  sug({ kind: "limit", rule: "Hand off when the buyer asks for a site visit", ruleHe: "", maxDiscountPercent: 0, setting: "hand_off", when: "asks for a site visit" }, ev("a")),
  sug({ kind: "never", rule: "Never promise an install date", ruleHe: "" }, ev("a", "b")),
  sug({ kind: "tone", text: "Calm and plain.", textHe: "" }, ev("b")),
  sug({ kind: "goal", text: "Sell roofs.", textHe: "" }, ev("a")),
  sug({ kind: "opener", leadsAskAbout: "Roofs", openingQuestion: "" }, ev("a")),
  sug({ kind: "never", rule: "Decided already", ruleHe: "" }, ev("a"), "accepted"),
];
const pieces = piecesFromSuggestions(items, links, new Map(), { id: "run1", finishedAt: "2026-12-15T10:00:00.000Z", callsInCorpus: 3 }, { total: 5, calls: 3 });

describe("the stub provider: waiting suggestions as pieces", () => {
  it("New pieces with evidence quotes, support as distinct sources, the bulk rule; other kinds elsewhere", () => {
    expect(pieces.sources).toEqual({ total: 5, calls: 3, documents: 2 });
    const q = pieces.steps[0]!;
    expect(q).toMatchObject({ stepId: "understand", runnable: true });
    expect(q.questions.map((x) => [x.label, x.purpose, x.support, x.seenTwice])).toEqual([
      ["Number of roofs", "quote", { unit: "calls", n: 2, of: 3 }, true],
      ["Budget", "pitch", { unit: "calls", n: 1, of: 3 }, false],
    ]);
    expect(q.questions[0]!.quotes[0]).toEqual({ sourceId: CALL_A, sourceTitle: "Call with Kessler", sourceKind: "call", locator: "01:57", locatorKind: "minute", quote: "How many roofs?", href: "/app/x/setup/sources/a#l-3" });
    const price = pieces.anyTime.pricesAndOffers[0]!;
    expect([price.text, price.target, price.support, price.alone, price.seenTwice]).toEqual(["Up to 10% for schools", "limit", { unit: "documents", n: 1 }, "money_or_legal", false]);
    expect(pieces.anyTime.rules.map((r) => [r.target, r.text])).toEqual([["limit", "Hand off when the buyer asks for a site visit"], ["never", "Never promise an install date"]]);
    expect(pieces.anyTime.howItWrites.map((r) => r.text)).toEqual(["Calm and plain."]);
    expect(pieces.elsewhere.count).toBe(2);
    expect(pieces.endings).toEqual({ items: [], clear: null });
  });

  it("a decided suggestion is not a piece", () => {
    expect(pieces.anyTime.rules.some((r) => r.text === "Decided already")).toBe(false);
  });
});

describe("setupMapView with waiting suggestions", () => {
  const v = setupMapView(pb(), pieces);

  it("New questions go to their default home (Understand), after the step's own, with tag and evidence", () => {
    const u = rows(cardOf(v, "understand"), "questions");
    expect(u.map((r) => [r.text, r.status, r.tag, r.evidence])).toEqual([
      ["Business type", "standard", "quote", null], ["Number of sites", "standard", "quote", null],
      ["Number of roofs", "new", "quote", { n: 2, unit: "calls" }], ["Budget", "new", "pitch", { n: 1, unit: "calls" }],
    ]);
    expect(u[2]).toMatchObject({ second: "How many roofs do you have?", actions: ["accept", "remove", "edit"], bulk: true });
    expect(u[3]!.bulk).toBeUndefined();
  });

  it("counts and pills: per card, per tab, the summary; Understand '2 to review', the others 'Nothing to review'", () => {
    expect(v.analysis).toBe(true);
    expect(cardOf(v, "understand").pill).toEqual({ kind: "review", text: "2 to review" });
    expect(cardOf(v, "open").pill).toEqual({ kind: "none", text: "Nothing to review" });
    expect(cardOf(v, "ending").pill).toEqual({ kind: "none", text: "Nothing to review" });
    expect(v.tabs.map((x) => x.count)).toEqual([2, 5]);
    expect(v.toReview).toBe(7);
    expect(v.summary).toBe("Your conversation, from 5 sources · 7 pieces to review");
    expect(v.key.map((k) => k.status)).toEqual(["new", "yours", "standard"]);
    expect(v.elsewhere).toBe(2);
    // Every card's count is the number of its New rows.
    for (const c of v.tabs.flatMap((x) => x.cards)) expect(c.toReview).toBe(rows(c).filter((r) => r.status === "new").length);
  });

  it("At any time: each New piece in its card and section; money is approved one by one", () => {
    expect(rows(cardOf(v, "objections")).map((r) => [r.text, r.second, r.status])).toEqual([["We already have a supplier", "Answer: Compare one site.", "new"]]);
    const offers = rows(cardOf(v, "prices"), "offers");
    expect(offers.at(-1)).toMatchObject({ text: "Up to 10% for schools", status: "new", alone: "money_or_legal", evidence: { n: 1, unit: "documents" } });
    expect(offers.at(-1)!.bulk).toBeUndefined();
    expect(rows(cardOf(v, "rules"), "limits").filter((r) => r.status === "new").map((r) => r.text)).toEqual(["Hand off when the buyer asks for a site visit"]);
    // New never-do rules sit above the platform's own rules.
    expect(rows(cardOf(v, "rules"), "never").map((r) => r.status)).toEqual(["new", "standard"]);
    expect(rows(cardOf(v, "writes"), "tone").map((r) => r.status)).toEqual(["standard", "new"]);
    expect(cardOf(v, "rules").pill!.text).toBe("2 to review");
    expect(v.bulk).toBe(2);
  });

  it("objections, limits and never-do rules are only New or Yours (the platform's own rules excepted, locked)", () => {
    const pv = setupMapView(pb({ objections: [{ objection: "Later", answer: "When?" }], neverDo: ["No dates"] }), pieces);
    const objs = rows(cardOf(pv, "objections"));
    expect(new Set(objs.map((r) => r.status))).toEqual(new Set(["yours", "new"]));
    expect(rows(cardOf(pv, "rules"), "never").filter((r) => r.status === "standard").every((r) => r.locked)).toBe(true);
  });
});

describe("setupMapView: steps and endings from the calls", () => {
  const base = piecesFromSuggestions([], links, new Map(), { id: "r", finishedAt: "2026-12-15T10:00:00.000Z", callsInCorpus: 4 }, { total: 4, calls: 4 });
  const p: AnalysisPieces = {
    ...base,
    steps: [
      { stepId: "understand", kind: "understand", ownName: null, share: { n: 4, of: 4 }, usualPosition: 2, runnable: true, goal: null, endsWhen: null, questions: [], says: [] },
      { kind: "book_meeting", ownName: { id: "own1", status: "new", support: { unit: "calls", n: 3, of: 4 }, quotes: [], seenTwice: true, text: "Site survey booking" }, share: { n: 3, of: 4 }, usualPosition: 3, runnable: false, notRunnable: "kind_not_built", goal: null, endsWhen: null, questions: [], says: [] },
    ],
    endings: {
      items: [
        { id: "e1", status: "standard", support: { unit: "calls", n: 1, of: 4 }, quotes: [], seenTwice: false, outcome: "paid_on_call", count: { n: 1, of: 4 }, runnable: true },
        { id: "e2", status: "new", support: { unit: "calls", n: 2, of: 4 }, quotes: [], seenTwice: true, outcome: "meeting_booked", count: { n: 2, of: 4 }, runnable: false },
      ],
      clear: null,
    },
  };
  const v = setupMapView(pb(), p);

  it("'Seen in N of M calls' on a step; a step the agent cannot run yet is dashed, 'Not available yet', at its usual place", () => {
    expect(cardOf(v, "understand").seen).toBe("Seen in 4 of 4 calls");
    const conv = v.tabs[0]!.cards.map((c) => c.id);
    expect(conv).toEqual(["open", "understand", "seen.1", "recommend", "quote_close", "order_form", "after", "ending"]);
    const seen = cardOf(v, "seen.1");
    expect([seen.name, seen.kind, seen.dashed, seen.pill]).toEqual(["Site survey booking", "Book a meeting", true, { kind: "not_available", text: "Not available yet" }]);
  });

  it("no clear ending: the grey 'No clear ending' pill (ruling 9), the counts, and that only one ending can run", () => {
    const e = cardOf(v, "ending");
    expect(e.pill).toEqual({ kind: "no_clear_ending", text: "No clear ending" });
    expect(rows(e).map((r) => [r.text, r.second, r.status, r.actions])).toEqual([
      ["Order on the call", "Seen in 1 of 4 calls", "standard", []],
      ["A meeting is booked", "Seen in 2 of 4 calls", "new", []],
    ]);
    expect(e.sections[0]!.note).toBe("Only 'Order on the call' can be run today.");
  });
});

describe("URL state", () => {
  const withA = setupMapView(pb(), pieces);
  const none = setupMapView(pb(), null);

  it("the tab follows the open card; an unknown card opens nothing; an unknown tab is the conversation", () => {
    expect(mapState(withA, { open: "rules" })).toMatchObject({ tab: "any", open: expect.objectContaining({ id: "rules" }) });
    expect(mapState(withA, { tab: "conversation", open: "rules" }).tab).toBe("any");
    expect(mapState(withA, { open: "nope", tab: "x" })).toMatchObject({ tab: "conversation", open: null });
    expect(mapState(withA, { tab: "any" }).tab).toBe("any");
  });

  it("show: To review when the open card has something waiting, else All; with no analysis always All", () => {
    expect(mapState(withA, { open: "understand" }).show).toBe("review");
    expect(mapState(withA, { open: "open" }).show).toBe("all");
    expect(mapState(withA, { open: "understand", show: "all" }).show).toBe("all");
    expect(mapState(none, { open: "understand", show: "review" }).show).toBe("all");
    const u = cardOf(withA, "understand").sections.find((s) => s.id === "questions")!;
    expect(rowsShown(u, "review").map((r) => r.text)).toEqual(["Number of roofs", "Budget"]);
    expect(rowsShown(u, "all")).toHaveLength(4);
  });

  it("view: Steps unless the map is on and asked for", () => {
    expect(flowViewParam({ view: "map" }, true)).toBe("map");
    expect(flowViewParam({ view: "map" }, false)).toBe("steps");
    expect(flowViewParam({}, true)).toBe("steps");
  });
});
