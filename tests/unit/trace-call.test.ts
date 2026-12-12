/**
 * The call trace helper (lib/trace/call.ts) without a database: guards and the opening belong to the line row() is
 * called for (taken before the write is awaited), a failed write drops them, the record's model is the caller's
 * realtime model, and guard() keeps codes and numbers only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/types";
import { defaultPlaybook } from "@/lib/agent/playbook";
import type { TraceRecorder, TurnRecordWrite } from "@/lib/trace/store";
import type { TurnRecord } from "@/lib/trace/types";

// addTools reads and updates the stored record: a map stands in for the table.
const stored = vi.hoisted(() => ({ records: new Map<string, unknown>(), updates: 0 }));
vi.mock("@/lib/trace/store", async (orig) => ({
  ...(await orig<typeof import("@/lib/trace/store")>()),
  turnRecordOf: async (_db: unknown, _a: string, id: string) => stored.records.get(id) ?? null,
  updateTurnRecord: async (_db: unknown, _a: string, id: string, r: unknown) => { stored.updates++; stored.records.set(id, r); return true; },
}));
const { guardDetailOf, GUARD_CODE, newCallTrace, withLateTools } = await import("@/lib/trace/call");

const db = {} as Db;
const version = { id: "v-1", number: 2, status: "live", playbook: defaultPlaybook("Polar", 700), model: "claude-chat-model", effort: null };
const init = (recorder: TraceRecorder) => ({ accountId: "a", conversationId: "c", sessionId: "s", isTest: true, version, model: "gpt-realtime-x", build: "dev", recorder, waitUntil: null });

/** A writer whose writes finish only when the test releases them, in any order. */
function gatedRecorder() {
  const writes: { w: TurnRecordWrite; release: () => void; fail: (e: Error) => void }[] = [];
  const recorder: TraceRecorder = (_db, w) => new Promise<void>((resolve, reject) => { writes.push({ w, release: resolve, fail: reject }); });
  return { writes, recorder };
}

afterEach(() => vi.restoreAllMocks());

describe("row(): guards and the opening belong to their own line", () => {
  it("two overlapping rows do not share guards; the opening goes on the first line only", async () => {
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    trace.instructions("INSTR", { promptCode: "voice-lean" });
    trace.opening({ continuing: false, expected: "What do you keep cold?", language: "en" });
    trace.guard("price_cut", 42);
    const first = trace.rowSettled("m1");
    // The first write is still in flight: guards logged now belong to the second line.
    trace.guard("filler_cut", "len:7");
    const second = trace.rowSettled("m2");
    expect(g.writes).toHaveLength(2);
    g.writes[1].release();
    g.writes[0].release();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    const [w1, w2] = g.writes.map((x) => x.w.record);
    expect(w1.guards).toEqual([{ kind: "voice", code: "price_cut", detail: "42" }]);
    expect(w2.guards).toEqual([{ kind: "voice", code: "filler_cut", detail: "len:7" }]);
    expect(w1.parts.opening).toEqual({ source: "welcome_prompt", expected: "What do you keep cold?", language: "en" });
    expect(w2.parts.opening).toBeNull();
  });

  it("a failed write drops its line's guards and opening (logged with the count); the next line starts clean", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    trace.opening({ continuing: true, language: "en" });
    trace.guard("price_cut", 3);
    trace.guard("tail_cut");
    const failed = trace.rowSettled("m1");
    g.writes[0].fail(new Error("db down"));
    expect(await failed).toBe(false);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("2 guard(s) and the opening dropped"), "Error");
    const next = trace.rowSettled("m2");
    g.writes[1].release();
    expect(await next).toBe(true);
    expect(g.writes[1].w.record.guards).toEqual([]);
    expect(g.writes[1].w.record.parts.opening).toBeNull();
  });

  it("the record's model is the caller's realtime model, not the version's chat model; a row may name its own", async () => {
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    const a = trace.rowSettled("m1");
    const b = trace.rowSettled("m2", { model: { tokens: { in: 1, out: 2, cacheRead: 0, cacheWrite: 0 } } });
    const c = trace.rowSettled("m3", { model: { id: "gpt-realtime-y" } });
    for (const w of g.writes) w.release();
    await Promise.all([a, b, c]);
    expect(g.writes.map((x) => x.w.record.model.id)).toEqual(["gpt-realtime-x", "gpt-realtime-x", "gpt-realtime-y"]);
    expect(g.writes[1].w.record.model.tokens).toEqual({ in: 1, out: 2, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("guard(): codes and lengths, never words", () => {
  it("a detail is a finite number or a short code; anything else is dropped", () => {
    expect(guardDetailOf(42)).toBe("42");
    expect(guardDetailOf(0)).toBe("0");
    expect(guardDetailOf(1.5)).toBe("1.5");
    expect(guardDetailOf("len:42")).toBe("len:42");
    expect(guardDetailOf("price_cut.v2-a")).toBe("price_cut.v2-a");
    expect(guardDetailOf("a".repeat(64))).toBe("a".repeat(64));
    for (const bad of ["", "a".repeat(65), "too expensive", "Price", "len=42", "₪12,345", "שלום", "x\n", NaN, Infinity, null, undefined, {}, ["a"], true]) {
      expect(guardDetailOf(bad), String(bad)).toBeUndefined();
    }
    expect(GUARD_CODE.test("price_cut")).toBe(true);
  });

  it("an invalid detail is dropped from the guard; an invalid code drops the guard", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    trace.guard("price_cut", "the buyer said it costs too much");
    trace.guard("Buyer said hello");
    trace.guard("tail_cut", 12);
    const row = trace.rowSettled("m1");
    g.writes[0].release();
    await row;
    expect(g.writes[0].w.record.guards).toEqual([{ kind: "voice", code: "price_cut" }, { kind: "voice", code: "tail_cut", detail: "12" }]);
  });
});

describe("row(): fire-and-forget for the engine", () => {
  it("returns nothing (no promise to await) and hands the write to the host's waitUntil", async () => {
    const handed: Promise<unknown>[] = [];
    const g = gatedRecorder();
    const trace = newCallTrace(db, { ...init(g.recorder), waitUntil: (p) => { handed.push(p); } });
    trace.guard("price_cut", 1);
    const out = trace.row("m1", { tools: [] });
    expect(out).toBeUndefined();
    expect(handed).toHaveLength(1);
    // The guard was taken by the line before the write ran.
    trace.guard("tail_cut");
    g.writes[0].release();
    await handed[0];
    expect(g.writes[0].w.record.guards).toEqual([{ kind: "voice", code: "price_cut", detail: "1" }]);
  });

  it("never throws or rejects: a writer that throws (even synchronously) only logs", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handed: Promise<unknown>[] = [];
    const trace = newCallTrace(db, { ...init((() => { throw new Error("boom"); }) as unknown as TraceRecorder), waitUntil: (p) => { handed.push(p); } });
    expect(() => trace.row("m1")).not.toThrow();
    await expect(handed[0]).resolves.toBe("done");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("call line not recorded"), "Error");
  });

  it("a broken waitUntil does not break the engine: the write still runs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const g = gatedRecorder();
    const trace = newCallTrace(db, { ...init(g.recorder), waitUntil: () => { throw new Error("no host"); } });
    expect(() => trace.row("m1")).not.toThrow();
    expect(g.writes).toHaveLength(1);
    g.writes[0].release();
  });

  it("the tools the engine passes are copied when row() is called (a later push does not reach the record)", async () => {
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    const tools = [{ name: "update_deal_state", input: {}, outcome: "refused" as const, rule: "r", result: {} }];
    const p = trace.rowSettled("m1", { tools });
    tools.push({ name: "lookup_knowledge", input: { query: "x" }, outcome: "refused" as const, rule: "r2", result: {} });
    g.writes[0].release();
    await p;
    expect(g.writes[0].w.record.guards.map((x) => x.tool)).toEqual(["update_deal_state"]);
  });
});

describe("guard(): sync and light", () => {
  it("returns nothing, logs nothing for a valid code, and keeps only kind, code and detail", async () => {
    const log = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    expect(trace.guard("price_cut", 7)).toBeUndefined();
    trace.guard("tail_cut");
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    const p = trace.rowSettled("m1");
    g.writes[0].release();
    await p;
    expect(g.writes[0].w.record.guards.map((x) => Object.keys(x))).toEqual([["kind", "code", "detail"], ["kind", "code"]]);
  });

  it("an invalid code logs the one warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    newCallTrace(db, init(gatedRecorder().recorder)).guard("Not a code");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

const knowledgeTool = { name: "lookup_knowledge", input: { query: "warranty 4111 1111 1111 1111" }, outcome: "ok" as const, result: { facts: [{ id: "f-1", source: "Terms" }] } };
const objectionTool = {
  name: "update_deal_state", input: { objection: { play: "too_expensive", step: 2, attempt: true, status: "open" } }, outcome: "ok" as const,
  result: { objection_recorded: { play: "too_expensive", status: "open", steps_used: [1, 2], attempts: 1 } },
};
const refusedTool = { name: "create_quote", input: {}, outcome: "refused" as const, rule: "Missing details", result: { ok: false } };

describe("addTools(): late tools merge into the line's record", () => {
  it("withLateTools adds tool guards and lookups, replaces the objection, keeps the voice guards and the opening", () => {
    const base = {
      v: 1, kind: "reply", channel: "call", governed: {} as TurnRecord["governed"], step: null,
      parts: { opening: { source: "welcome_prompt" }, openObjection: null, cards: [], approvedAnswersInStable: 0, playFactsInStable: 0 },
      objection: null, knowledge: [], guards: [{ kind: "voice", code: "price_cut" }], model: { id: "x", rounds: 0, tokens: null }, ms: null,
    } as TurnRecord;
    const out = withLateTools(base, [knowledgeTool, objectionTool, refusedTool], version.playbook);
    expect(out.guards).toEqual([{ kind: "voice", code: "price_cut" }, { kind: "tool_refused", tool: "create_quote", rule: "Missing details" }]);
    expect(out.knowledge).toEqual([{ query: expect.not.stringContaining("4111 1111"), facts: [{ id: "f-1", sourceId: null, locator: null, label: "Terms" }] }]);
    expect(out.objection).toMatchObject({ play: "too_expensive", step: 2, attempt: true, stepsUsed: [1, 2], attempts: 1 });
    expect(out.parts.opening).toEqual({ source: "welcome_prompt" });
    expect(withLateTools(base, [], version.playbook)).toBe(base);
    // No objection in the late tools: the stored one stays.
    const withObj = { ...base, objection: out.objection };
    expect(withLateTools(withObj, [refusedTool], version.playbook).objection).toEqual(out.objection);
  });

  it("waits for the line's own row write, then updates the stored record; returns nothing", async () => {
    stored.records.clear();
    const handed: Promise<unknown>[] = [];
    const recorder: TraceRecorder = async (_db, w) => { await new Promise((r) => setTimeout(r, 5)); stored.records.set(w.messageId, w.record); };
    const trace = newCallTrace(db, { ...init(recorder), waitUntil: (p) => { handed.push(p); } });
    trace.row("m1");
    expect(trace.addTools("m1", [knowledgeTool, refusedTool])).toBeUndefined();
    await Promise.all(handed);
    const rec = stored.records.get("m1") as TurnRecord;
    expect(rec.knowledge).toHaveLength(1);
    expect(rec.guards).toEqual([{ kind: "tool_refused", tool: "create_quote", rule: "Missing details" }]);
  });

  it("a message without a record is left alone (logged), never throws", async () => {
    stored.records.clear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const trace = newCallTrace(db, init(gatedRecorder().recorder));
    const before = stored.updates;
    expect(await trace.addToolsSettled("nope", [refusedTool])).toBe(false);
    expect(stored.updates).toBe(before);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("has no record"));
    expect(() => trace.addTools("nope", [refusedTool])).not.toThrow();
  });
});
