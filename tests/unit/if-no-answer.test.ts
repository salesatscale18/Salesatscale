/**
 * "If the buyer does not answer" (design 2C; owner-approved wording M1 to M4, 15 Dec 2026): per question needed for the
 * quote, "Quote on a stated assumption after two asks" (the default, absent) or "Must have" (no quote without it). The
 * storage and its save paths, the chat's price step and stage line, the refusal's next, Compare, and the Make live gate
 * for a company that takes calls. Pure.
 */
import { describe, expect, it } from "vitest";
import type { Playbook } from "@/db/schema";
import { defaultPlaybook, parsePlaybookRows } from "@/lib/agent/playbook";
import { applyPlaybookChange, buildDraftQuestions, readPlaybookChange, readStepQuestionChange, storedRowsInput } from "@/lib/agent/playbook-save";
import { chatPriceNext, chatPriceStep, missingFieldsOf, mustHaveNext, priceQuestionBlock } from "@/lib/agent/v2/price-ask";
import { quoteNext } from "@/lib/agent/v2/turn";
import { NO_DONE, stageBlockV2 } from "@/lib/agent/v2/stage";
import { NO_STAGE_FACTS } from "@/lib/agent/core/stage";
import { PRICE_ASKED_KEY } from "@/lib/agent/core/facts";
import { diffVersions } from "@/lib/agent/version-diff";
import { makeLiveCallsProblem, mustHaveCallsReason, mustHaveQuestions, usesMustHave } from "@/lib/agent/service";
import { flowStepEditor } from "@/lib/agent/flow-view";
import type { DealFieldValue } from "@/db/schema";

const base = defaultPlaybook("Polar", 500);
const marked = (keys: string[]): Playbook => ({ ...base, fields: base.fields.map((f) => (keys.includes(f.key) ? { ...f, ifNoAnswer: "must_have" as const } : f)) });
const val = (value: string): DealFieldValue => ({ value, provenance: "inferred", updatedAt: "2026-12-01T00:00:00Z" });
const asked = (n: number, keys = ["business_type", "sites"]) => Object.fromEntries(keys.map((k) => [`_asked_${k}`, val(String(n))]));

const M3_SITES = "no quote without it: say plainly that you cannot give an exact price without it, and offer a call with our sales team (request_callback), or hand over if this seller's rules say so (must have, asked twice: Number of sites)";

describe("storage: one optional key, only on a field needed for the quote, the default not stored", () => {
  const rows = (ifNoAnswer: string, stage = "before_quote") => parsePlaybookRows({ ...storedRowsInput(base), fields: [{ label: "Number of sites", stage, ifNoAnswer }] });
  it("must_have is stored; assume (the default) is not", () => {
    const m = rows("must_have");
    expect(m.ok && m.value.fields[0].ifNoAnswer).toBe("must_have");
    const a = rows("assume");
    expect(a.ok && "ifNoAnswer" in a.value.fields[0]).toBe(false);
  });
  it("only with stage before_quote; an unknown value is refused at its row", () => {
    const o = rows("must_have", "optional");
    expect(o.ok && "ifNoAnswer" in o.value.fields[0]).toBe(false);
    const bad = rows("maybe");
    expect(!bad.ok && bad.errors["field.0.ifNoAnswer"]).toBeTruthy();
  });
  it("the default playbook stores nothing (its bytes are unchanged)", () => {
    expect(base.fields.some((f) => "ifNoAnswer" in f)).toBe(false);
    expect(storedRowsInput(base).fields.some((f) => "ifNoAnswer" in f)).toBe(false);
  });
  it("What it asks: a row change carries it; a row sent without it keeps the stored value", () => {
    const change = readPlaybookChange({ kind: "edit", list: "fields", index: 1, item: { key: "sites", label: "Number of sites", stage: "before_quote", example: "", ifNoAnswer: "must_have" } });
    const applied = applyPlaybookChange(storedRowsInput(base), change!);
    const parsed = applied.ok ? parsePlaybookRows(applied.input) : null;
    expect(parsed?.ok && parsed.value.fields.find((f) => f.key === "sites")?.ifNoAnswer).toBe("must_have");
  });
  it("the step editor: edit sets and clears it, a change that does not send it keeps it, a move keeps it", () => {
    const set = buildDraftQuestions(base as never, readStepQuestionChange({ op: "edit", step: "understand", ref: { field: "sites" }, item: { label: "Number of sites", need: "quote", example: "", ifNoAnswer: "must_have" } })!);
    if (!set.ok) throw new Error(JSON.stringify(set.errors));
    expect(set.value.fields!.find((f) => f.key === "sites")?.ifNoAnswer).toBe("must_have");
    const kept = buildDraftQuestions(set.value, { op: "edit", step: "understand", ref: { field: "sites" }, item: { label: "Sites", need: "quote", example: "" } });
    expect(kept.ok && kept.value.fields!.find((f) => f.key === "sites")).toMatchObject({ label: "Sites", ifNoAnswer: "must_have" });
    const moved = buildDraftQuestions(set.value, { op: "move", step: "understand", ref: { field: "sites" }, to: "recommend" });
    expect(moved.ok && moved.value.fields!.find((f) => f.key === "sites")?.ifNoAnswer).toBe("must_have");
    const other = buildDraftQuestions(set.value, { op: "edit", step: "understand", ref: { field: "business_type" }, item: { label: "Business type", need: "quote", example: "" } });
    expect(other.ok && other.value.fields!.find((f) => f.key === "sites")?.ifNoAnswer).toBe("must_have");
    const cleared = buildDraftQuestions(set.value, { op: "edit", step: "understand", ref: { field: "sites" }, item: { label: "Number of sites", need: "quote", example: "", ifNoAnswer: "assume" } });
    expect(cleared.ok && "ifNoAnswer" in cleared.value.fields!.find((f) => f.key === "sites")!).toBe(false);
    const pitch = buildDraftQuestions(set.value, { op: "edit", step: "understand", ref: { field: "sites" }, item: { label: "Number of sites", need: "pitch", example: "" } });
    expect(pitch.ok && "ifNoAnswer" in pitch.value.fields!.find((f) => f.key === "sites")!).toBe(false);
  });
  it("the step editor's row shows it for a question needed for the quote only", () => {
    const rows = flowStepEditor(marked(["sites"]) as never, "understand").board!.items;
    expect(rows.find((r) => "field" in r.ref && r.ref.field === "sites")?.ifNoAnswer).toBe("must_have");
    expect(rows.find((r) => "field" in r.ref && r.ref.field === "business_type")?.ifNoAnswer).toBe("assume");
  });
});

describe("the chat's price step (M4) and stage line (M2)", () => {
  it("assume only when every missing field allows it; a must-have asked twice: no quote", () => {
    const f = { ...asked(2), [PRICE_ASKED_KEY]: val("yes") };
    expect(chatPriceStep(1, missingFieldsOf(base, f))).toEqual({ kind: "assume", missing: ["Business type", "Number of sites"] });
    const step = chatPriceStep(1, missingFieldsOf(marked(["sites"]), f));
    expect(step).toEqual({ kind: "must_have", missing: ["Number of sites"] });
    expect(chatPriceNext(step, true, { callWith: "our sales team" } as never)).toBe(M3_SITES);
    // Not yet asked twice: the ask, as today.
    expect(chatPriceStep(1, missingFieldsOf(marked(["sites"]), asked(1))).kind).not.toBe("must_have");
  });
  it("the per-turn price block names the must-have step; with nothing marked it is as today", () => {
    const f = asked(2);
    expect(priceQuestionBlock(1, true, missingFieldsOf(marked(["sites"]), f), { callWith: "our sales team" } as never)).toContain(`Now: ${M3_SITES}.`);
    expect(priceQuestionBlock(1, true, missingFieldsOf(base, f))).toContain("Now: make the quote now on a stated assumption for Business type and Number of sites");
  });
  it("M2: a fourth group in the Missing for the quote line; none marked: the line as today", () => {
    const block = (p: Playbook) => stageBlockV2({ ...NO_STAGE_FACTS, quote: "none", playbook: p, fields: asked(2), objections: null, agentMessages: 3, done: NO_DONE }).block;
    expect(block(base)).toContain("Missing for the quote: asked twice (quote with assumed, and say the assumption): Business type, Number of sites.");
    expect(block(marked(["sites"]))).toContain("Missing for the quote: asked twice (quote with assumed, and say the assumption): Business type; asked twice, must have (no quote without it: say so plainly, then offer a call or hand over as this seller's rules say): Number of sites.");
  });
});

describe("create_quote's refusal on chat (M3)", () => {
  it("the next of the must-have refusal, with the seller's call role", () => {
    expect(quoteNext({ ok: false, refused: true, rule: "Must-have field missing", missing: ["Number of sites"] }, undefined, "our sales team")).toBe(M3_SITES);
    expect(mustHaveNext(["A", "B"], "Dana")).toContain("offer a call with Dana (request_callback)");
    expect(mustHaveNext(["A", "B"], "Dana")).toContain("(must have, asked twice: A, B)");
  });
});

describe("Compare and Make live", () => {
  const version = (playbook: Playbook) => ({ playbook, model: "m", effort: "medium", voiceSettings: null });
  const diff = (a: Playbook, b: Playbook) => diffVersions(version(a), version(b), { platformDetails: false, voiceModel: { before: "x", after: "x" } });
  it("Compare: one row when a question becomes Must have; none otherwise", () => {
    const rows = diff(base, marked(["sites"])).filter((r) => r.item.includes("If the buyer does not answer"));
    expect(rows.map((r) => r.item)).toEqual(["Number of sites · If the buyer does not answer"]);
    expect(diff(base, base)).toEqual([]);
  });
  it("Make live: a version that uses Must have is refused for a company that takes calls, with a plain sentence", () => {
    expect(usesMustHave(base.fields)).toBe(false);
    expect(usesMustHave(marked(["sites"]).fields)).toBe(true);
    expect(makeLiveCallsProblem({ flow: undefined, fields: marked(["sites"]).fields, voiceSettings: null, takesCalls: true })).toBe(
      "The question \"Number of sites\" is set to \"Must have\", which works in chat only for now. Change it to \"Quote on a stated assumption after two asks\", or turn off buyer calls in Settings > Voice, to make this version live.",
    );
    expect(makeLiveCallsProblem({ flow: undefined, fields: marked(["sites"]).fields, voiceSettings: null, takesCalls: false })).toBeNull();
    expect(makeLiveCallsProblem({ flow: undefined, fields: base.fields, voiceSettings: null, takesCalls: true })).toBeNull();
  });
  it("Make live names the first Must have question, with \" (and {n} more)\" when there are several", () => {
    const both = marked(["business_type", "sites"]).fields;
    expect(mustHaveQuestions(both)).toEqual(["Business type", "Number of sites"]);
    expect(makeLiveCallsProblem({ flow: undefined, fields: both, voiceSettings: null, takesCalls: true })).toBe(
      "The question \"Business type\" (and 1 more) is set to \"Must have\", which works in chat only for now. Change it to \"Quote on a stated assumption after two asks\", or turn off buyer calls in Settings > Voice, to make this version live.",
    );
    expect(mustHaveCallsReason(["A", "B", "C"])).toMatch(/^The question "A" \(and 2 more\) is set to "Must have"/);
    // Read defensively: a field that is not before the quote, or not an object, is not counted.
    expect(mustHaveQuestions([{ label: "X", stage: "optional", ifNoAnswer: "must_have" }, null, "x"])).toEqual([]);
  });
});
