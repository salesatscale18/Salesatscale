/**
 * The call trace helper (lib/trace/call.ts) without a database: guards and the opening belong to the line row() is
 * called for (taken before the write is awaited), a failed write drops them, the record's model is the caller's
 * realtime model, and guard() keeps codes and numbers only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/types";
import { defaultPlaybook } from "@/lib/agent/playbook";
import { guardDetailOf, GUARD_CODE, newCallTrace } from "@/lib/trace/call";
import type { TraceRecorder, TurnRecordWrite } from "@/lib/trace/store";

const db = {} as Db;
const version = { id: "v-1", number: 2, status: "live", playbook: defaultPlaybook("Polar", 700), model: "claude-chat-model", effort: null };
const init = (recorder: TraceRecorder) => ({ accountId: "a", conversationId: "c", sessionId: "s", isTest: true, version, model: "gpt-realtime-x", build: "dev", recorder });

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
    const first = trace.row("m1");
    // The first write is still in flight: guards logged now belong to the second line.
    trace.guard("filler_cut", "len:7");
    const second = trace.row("m2");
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
    const failed = trace.row("m1");
    g.writes[0].fail(new Error("db down"));
    expect(await failed).toBe(false);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("2 guard(s) and the opening dropped"), "Error");
    const next = trace.row("m2");
    g.writes[1].release();
    expect(await next).toBe(true);
    expect(g.writes[1].w.record.guards).toEqual([]);
    expect(g.writes[1].w.record.parts.opening).toBeNull();
  });

  it("the record's model is the caller's realtime model, not the version's chat model; a row may name its own", async () => {
    const g = gatedRecorder();
    const trace = newCallTrace(db, init(g.recorder));
    const a = trace.row("m1");
    const b = trace.row("m2", { model: { tokens: { in: 1, out: 2, cacheRead: 0, cacheWrite: 0 } } });
    const c = trace.row("m3", { model: { id: "gpt-realtime-y" } });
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
    const row = trace.row("m1");
    g.writes[0].release();
    await row;
    expect(g.writes[0].w.record.guards).toEqual([{ kind: "voice", code: "price_cut" }, { kind: "voice", code: "tail_cut", detail: "12" }]);
  });
});
