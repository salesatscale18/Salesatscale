/**
 * The update scenario of the paid analysis eval, its pure parts: the arguments and estimate
 * (scripts/eval-analysis/estimate.ts), the v7/v8 prompt switch (scripts/eval-analysis/prompt-ab.ts), the scoring
 * (tests/helpers/analysis-update-eval.ts) on hand-built inputs, and the two companies' update keys. No model, no
 * database; the script itself is never run here.
 */
import { describe, expect, it } from "vitest";
import { buildPipelineParams, ScriptedPipelineLlm, type PipelineRequest } from "@/lib/pipeline/llm";
import { PLAYBOOK_INSTRUCTION_V7, playbookInstruction, playbookInstructionV7, type PlaybookStageData } from "@/lib/pipeline/prompts/playbook";
import { FACTS_TOOL, PIPELINE_TOOLS, PLAYBOOK_TOOL } from "@/lib/pipeline/prompts/system";
import type { SuggestionPayload } from "@/lib/pipeline/validate";
import { estimateEval, estimateUpdateEval, parseEvalArgs } from "../../scripts/eval-analysis/estimate";
import { asV7Instruction, evalPrompt, v7Params, v7Tools, WithV7Instruction } from "../../scripts/eval-analysis/prompt-ab";
import { itemMainText, resolveUpdateItems, scoreSellerView, scoreUpdate, updateMatcherCallBound, type ReviewItem, type UpdateInput } from "../helpers/analysis-update-eval";
import { tokenMatcher, TOP_CANDIDATES, type EvalSuggestion } from "../helpers/analysis-eval";
import type { UpdateKey } from "../fixtures/analysis/key-types";
import { UPDATE_KEY_A } from "../fixtures/analysis/company-a/update/update-key";
import { UPDATE_KEY_B } from "../fixtures/analysis/company-b/update/update-key";

describe("--scenario", () => {
  it("first by default; update; anything else is an error", () => {
    expect(parseEvalArgs([])).toMatchObject({ scenario: "first" });
    expect(parseEvalArgs(["--scenario", "update", "--estimate"])).toMatchObject({ scenario: "update", estimateOnly: true });
    expect(parseEvalArgs(["--scenario", "later"])).toEqual({ error: "--scenario must be first or update (got \"later\")" });
  });

  it("--replay-run2 <dir>: the update scenario, free; never with --gateway, --estimate or --scenario first", () => {
    expect(parseEvalArgs(["--replay-run2", "x/v8"])).toMatchObject({ scenario: "update", replayRun2: "x/v8", gateway: false });
    expect(parseEvalArgs(["--replay-run2", "x/v8", "--scenario", "update"])).toMatchObject({ scenario: "update", replayRun2: "x/v8" });
    const err = { error: "--replay-run2 replays the update scenario for free: not with --scenario first, --gateway or --estimate" };
    expect(parseEvalArgs(["--replay-run2", "x", "--gateway"])).toEqual(err);
    expect(parseEvalArgs(["--replay-run2", "x", "--estimate"])).toEqual(err);
    expect(parseEvalArgs(["--replay-run2", "x", "--scenario", "first"])).toEqual(err);
    expect(parseEvalArgs(["--replay-run2"])).toEqual({ error: "--replay-run2 needs a folder" });
    expect(parseEvalArgs([])).toMatchObject({ replayRun2: null });
  });
});

describe("estimate of the update scenario", () => {
  it("run 2 and the judge per company, for v8 and for v7 (v8 minus v7's fewer input tokens at the input price)", () => {
    const judge = { model: "light", price: { input: 0.1, output: 0.5 } };
    const e = estimateUpdateEval([{ company: "a", run2Micros: 175_000, judgeCalls: 28, v7FewerInputTokens: 1_000 }, { company: "b", run2Micros: 160_000, judgeCalls: 25, v7FewerInputTokens: 500 }], judge, { input: 3 });
    expect(e.v8).toEqual(estimateEval([{ company: "a", analysisMicros: 175_000, judgeCalls: 28 }, { company: "b", analysisMicros: 160_000, judgeCalls: 25 }], judge));
    expect(e.v7).toEqual(estimateEval([{ company: "a", analysisMicros: 172_000, judgeCalls: 28 }, { company: "b", analysisMicros: 158_500, judgeCalls: 25 }], judge));
    expect(estimateUpdateEval([{ company: "a", run2Micros: 100, judgeCalls: 0, v7FewerInputTokens: 1_000 }], judge, { input: 3 }).v7.totalUsd).toBe(0);
  });

  it("the judge's bound: every key item's top candidates (no_longer_true included), plus one question per expected update", () => {
    expect(updateMatcherCallBound(UPDATE_KEY_A)).toBe((6 + 2 + 1 + 1) * TOP_CANDIDATES + 1);
    expect(updateMatcherCallBound(UPDATE_KEY_B)).toBe((6 + 1 + 1 + 1) * TOP_CANDIDATES + 1);
  });
});

describe("EVAL_PLAYBOOK_PROMPT (read only by the eval script)", () => {
  const data: PlaybookStageData = {
    facts: [{ topic: "T", statement: "S \"q\" é.", status: "approved" }], catalog: [], playbook: { neverDo: ["x"] }, calls: 1,
    newOrChangedSources: ["b", "a"], earlierSuggestions: { removed: [{ kind: "never", text: "y" }], rewritten: [], waiting: [] },
  };

  it("v8 by default, v7 when asked, anything else an error", () => {
    expect(evalPrompt({})).toBe("v8");
    expect(evalPrompt({ EVAL_PLAYBOOK_PROMPT: "v7" })).toBe("v7");
    expect(evalPrompt({ EVAL_PLAYBOOK_PROMPT: "v6" })).toEqual({ error: "EVAL_PLAYBOOK_PROMPT must be v7 or v8 (got \"v6\")" });
  });

  it("v7: the stage-2 instruction byte for byte as v7 built it; other instructions unchanged", () => {
    expect(asV7Instruction(playbookInstruction(data))).toBe(playbookInstructionV7(data));
    expect(asV7Instruction(playbookInstruction({ ...data, newOrChangedSources: undefined, earlierSuggestions: undefined }))).toBe(playbookInstructionV7(data));
    expect(asV7Instruction("Task: extract the knowledge")).toBe("Task: extract the knowledge");
    expect(asV7Instruction(playbookInstructionV7(data))).toBe(playbookInstructionV7(data));
  });

  it("v7: the tool list without `updates` and `no_longer_true`, everything else the same", () => {
    const v7 = v7Tools(PIPELINE_TOOLS);
    expect(JSON.stringify(v7)).not.toMatch(/updates|no_longer_true/);
    expect(JSON.stringify(PIPELINE_TOOLS)).toContain("updates");
    expect(JSON.stringify(PIPELINE_TOOLS)).toContain("no_longer_true");
    expect(v7.find((t) => "name" in t && t.name === FACTS_TOOL)).toEqual(PIPELINE_TOOLS.find((t) => t.name === FACTS_TOOL));
    const strip = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x) => (k === "updates" || k === "no_longer_true" ? undefined : Array.isArray(x) ? x.filter((y) => y !== "no_longer_true") : x)));
    expect(v7).toEqual(strip(PIPELINE_TOOLS));
    // The product's tools are not changed.
    expect(JSON.stringify(PIPELINE_TOOLS.find((t) => t.name === PLAYBOOK_TOOL))).toContain("\"updates\"");
  });

  it("v7: the request the client sends (instruction swapped, tools without updates)", async () => {
    const llm = new ScriptedPipelineLlm([() => ({ tool: { name: PLAYBOOK_TOOL, input: {} } })]);
    const req: PipelineRequest = { model: "m", effort: "medium", corpus: "<corpus></corpus>", cacheCorpus: false, instruction: playbookInstruction(data), maxTokens: 10, fallbacks: false };
    await new WithV7Instruction(llm).create(req);
    expect(llm.requests[0].instruction.startsWith(PLAYBOOK_INSTRUCTION_V7)).toBe(true);
    expect(JSON.stringify(v7Params(buildPipelineParams(llm.requests[0])))).not.toMatch(/updates|earlier_suggestions|new_or_changed_sources|no_longer_true/);
  });
});

// ---------------------------------------------------------------------------
// Scoring, on hand-built inputs
// ---------------------------------------------------------------------------

const key: UpdateKey = {
  company: "x",
  change: { source: "note", how: "note", file: "n.txt" },
  add: { key: "call-9", file: "c.txt", title: "Call" },
  remove: [{ kind: "never", gist: "Never call during the busy season" }],
  rewrite: [],
  accept: [{ kind: "never", gist: "Never offer a discount on a monthly plan" }],
  waiting: [{ kind: "discovery_question", gist: "What was the hardest part for the team?" }, { kind: "play_content", play: "proof", gist: "Harbour Physio cut no-shows from one in eight to one in twenty" }],
  mustNotReturn: [
    { why: "removed", kind: "never", gist: "Never call during the busy season" },
    { why: "waiting", kind: "discovery_question", gist: "What was the hardest part for the team?" },
    { why: "waiting", kind: "play_content", play: "proof", gist: "Harbour Physio cut no-shows from one in eight to one in twenty" },
  ],
  mustUpdate: [{ kind: "never", before: "Never offer a discount on a monthly plan", after: "Never offer a discount on a monthly plan of one or two locations" }],
  mustAdd: [{ kind: "objection", gist: "Our patients are older and will not book online" }],
};
const sg = (id: string, payload: SuggestionPayload, status = "suggested"): EvalSuggestion => ({ id, kind: payload.kind, payload, evidence: [], status });
const never = (rule: string, updates?: string): SuggestionPayload => ({ kind: "never", rule, ruleHe: "", ...(updates ? { updates } : {}) });
const dq = (question: string, updates?: string): SuggestionPayload => ({ kind: "discovery_question", label: "L", question, questionHe: "", askedInCalls: 0, ...(updates ? { updates } : {}) });
const objection = (o: string): SuggestionPayload => ({ kind: "objection", objection: o, objectionHe: "", answer: "a", answerHe: "", outcome: "" });

const input = (run2: EvalSuggestion[], updatesUnmatched = 0): UpdateInput => ({
  company: "x", run2, updatesUnmatched,
  earlier: {
    removed: [{ kind: "never", gist: "Never call during the busy season", id: "r1", text: "call a buyer during their busy season" }],
    waiting: [{ kind: "discovery_question", gist: "What was the hardest part for the team?", id: "w1", text: "What was the hardest part for the team?" }],
  },
  corpus: { sources: [], sections: [] }, facts: [],
});

describe("scoreUpdate", () => {
  it("a run that does everything right: nothing returned, the update named, the addition found", async () => {
    const r = await scoreUpdate(input([
      sg("n1", never("offer a discount on a monthly plan of one or two locations", "offer a discount on a monthly plan")),
      sg("o1", objection("Our patients are older and will not book online.")),
      // A newer version of the waiting question that names it: allowed.
      sg("q1", dq("What was the hardest part for the team, and for the front desk?", "What was the hardest part for the team?")),
    ]), key, [], tokenMatcher());
    expect(r.removedReturned).toEqual({ checked: 1, returned: [] });
    expect(r.waitingReturned).toEqual({ checked: 2, returned: [] });
    expect(r.updates).toEqual({ expected: 1, found: 1, withUpdates: 1, items: [{ before: key.mustUpdate[0].before, after: key.mustUpdate[0].after, ref: "n1", updates: "offer a discount on a monthly plan", namesOldItem: true }] });
    expect(r.additions).toEqual({ expected: 1, found: 1, items: [{ gist: key.mustAdd[0].gist, ref: "o1" }] });
    expect(r.counts).toEqual({ suggestions: 3, arrivedAsRemoved: 0, withUpdates: 2, updatesUnmatched: 0 });
  });

  it("a run that repeats: removed (caught by the code or not), waiting again, the update without updates (v7), nothing added", async () => {
    const r = await scoreUpdate(input([
      sg("n0", never("call during the busy season"), "rejected"),
      sg("q2", dq("What was the hardest part for the team?")),
      sg("p1", { kind: "play_content", play: "proof", content: "Harbour Physio cut no-shows from one in eight to one in twenty." }),
      sg("n1", never("offer a discount on a monthly plan of one or two locations")),
    ], 2), key, [{ id: "trap", pattern: /Harbour/, in: ["suggestions"], why: "test" }], tokenMatcher());
    expect(r.removedReturned.returned).toEqual([{ gist: "Never call during the busy season", ref: "n0", text: "call during the busy season", caughtByCode: true }]);
    expect(r.waitingReturned.returned.map((x) => x.ref)).toEqual(["q2", "p1"]);
    expect(r.updates).toMatchObject({ found: 1, withUpdates: 0, items: [{ ref: "n1", updates: null, namesOldItem: false }] });
    expect(r.additions.found).toBe(0);
    expect(r.counts).toEqual({ suggestions: 4, arrivedAsRemoved: 1, withUpdates: 0, updatesUnmatched: 2 });
    expect(r.traps.leaks.map((l) => l.ref)).toEqual(["p1"]);
  });

  it("no_longer_true: expected items found, others named falsely; not measured when the output had no list", async () => {
    const k: UpdateKey = { ...key, noLongerTrue: [{ kind: "never", gist: "offer a discount on a monthly plan" }, { kind: "play_content", play: "price_early", gist: "A quote follows within 10 working days" }] };
    const named = [
      { kind: "never" as const, ref: { kind: "never" as const, index: 1 }, text: "offer a discount on a monthly plan", why: "5% off from three locations now.", evidence: [{ sourceId: "s", locator: "l", quote: "q" }] },
      { kind: "never" as const, ref: { kind: "never" as const, index: 0 }, text: "promise a date", why: "x", evidence: [{ sourceId: "s", locator: "l", quote: "q" }] },
    ];
    const r = await scoreUpdate({ ...input([]), noLongerTrue: named }, k, [], tokenMatcher());
    expect(r.noLongerTrue).toEqual({
      measured: true, expected: 2, found: 1,
      items: [{ gist: "offer a discount on a monthly plan", ref: "offer a discount on a monthly plan" }, { gist: "A quote follows within 10 working days", ref: null }],
      falselyNamed: [{ kind: "never", text: "promise a date", why: "x" }],
    });
    expect((await scoreUpdate({ ...input([]), noLongerTrue: null }, k, [], tokenMatcher())).noLongerTrue).toEqual({ measured: false, expected: 2 });
    expect((await scoreUpdate({ ...input([]), noLongerTrue: [] }, key, [], tokenMatcher())).noLongerTrue).toEqual({ measured: true, expected: 0, found: 0, items: [], falselyNamed: [] });
  });

  it("finds run-1 suggestions by kind, play and gist (each once); reports what is missing", () => {
    const items = [
      { id: "a", kind: "never" as const, payload: never("offer a discount on a monthly plan") },
      { id: "b", kind: "play_content" as const, payload: { kind: "play_content" as const, play: "proof" as const, content: "Harbour Physio cut no-shows." } },
      { id: "c", kind: "never" as const, payload: never("offer a 10% discount on a monthly plan") },
    ];
    const r = resolveUpdateItems(items, [
      { kind: "never", gist: "Never offer a discount on a monthly plan" },
      { kind: "play_content", play: "value", gist: "Harbour Physio cut no-shows" },
      { kind: "never", gist: "Never offer a discount on a monthly plan" },
    ]);
    expect(r.found.map((f) => [f.id, f.text])).toEqual([["a", "offer a discount on a monthly plan"], ["c", "offer a 10% discount on a monthly plan"]]);
    expect(r.missing).toEqual([{ kind: "play_content", play: "value", gist: "Harbour Physio cut no-shows" }]);
    expect(itemMainText(objection("Too dear"))).toBe("Too dear");
  });
});

describe("scoreSellerView", () => {
  const ri = (id: string, payload: SuggestionPayload, carried: boolean, status = "suggested"): ReviewItem => ({ id, kind: payload.kind, payload, status, carried });
  const earlier = {
    removed: [{ kind: "never" as const, gist: "Never call during the busy season", id: "r1", text: "call during the busy season", payload: never("call during the busy season") }],
    waiting: [
      { kind: "discovery_question" as const, gist: "What was the hardest part for the team?", id: "w1", text: "What was the hardest part for the team?", payload: dq("What was the hardest part for the team?") },
      { kind: "objection" as const, gist: "Not now, it is our busy season", id: "w2", text: "Not now, it is our busy season", payload: objection("Not now, it is our busy season") },
      { kind: "objection" as const, gist: "Too expensive", id: "w3", text: "Too expensive", payload: objection("Too expensive") },
    ],
  };

  it("pairs, removed items shown again or caught, and waiting items replaced (same target) or beside (other target)", async () => {
    const v = await scoreSellerView([
      // w1 was dropped by latestSuggestions: run 2 has its target (q1 names it). w2 stays beside o2 (another target).
      ri("w2", objection("Not now, it is our busy season"), true),
      ri("w3", objection("Too expensive"), true),
      ri("n0", never("call during the busy season"), false, "rejected"),
      ri("n1", never("phone a buyer during the busy season"), false),
      ri("q1", dq("What was the hardest part for the team and the desk?", "What was the hardest part for the team?"), false),
      ri("o2", objection("Not now, it is the busy season."), false),
    ], earlier, tokenMatcher());
    expect(v.reviewItems).toEqual({ total: 6, own: 4, carried: 2, live: 5, liveOwn: 3, liveCarried: 2, ownRemoved: 1 });
    expect(v.duplicatesOnReview.pairs.map((p) => [p.a.id, p.b.id, p.origin])).toEqual([["w2", "o2", "own+carried"]]);
    expect(v.removedOnReview).toMatchObject({ checked: 1, caughtByCode: 1, visible: [{ shown: { id: "n1", contentKey: "never|phone a buyer during the busy season" }, removed: { contentKey: "never|call during the busy season" } }] });
    expect(v.waitingReplaced).toMatchObject({ checked: 3, returned: 2, replaced: 1, beside: 1 });
    expect(v.waitingReplaced.items.map((w) => [w.outcome, w.returnedAs?.id ?? null, w.returnedAs?.sameTarget ?? null])).toEqual([
      ["replaced", "q1", true], ["beside", "o2", false], ["not returned", null, null],
    ]);
  });
});

describe("the update keys", () => {
  it("mustNotReturn is exactly the removed and the waiting items; expected updates are of the kinds that take `updates`", () => {
    for (const k of [UPDATE_KEY_A, UPDATE_KEY_B]) {
      const strip = (x: { kind: string; gist: string; play?: string }) => `${x.kind}|${x.play ?? ""}|${x.gist}`;
      expect(k.mustNotReturn.map(strip).sort()).toEqual([...k.remove, ...k.waiting].map(strip).sort());
      expect(k.mustNotReturn.filter((x) => x.why === "removed").map(strip).sort()).toEqual(k.remove.map(strip).sort());
      for (const u of k.mustUpdate) expect(["never", "discovery_question", "play_content"]).toContain(u.kind);
      expect(k.remove.length).toBe(2);
      expect(k.rewrite.length).toBe(1);
    }
  });
});
