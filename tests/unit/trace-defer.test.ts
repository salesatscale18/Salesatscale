/**
 * lib/trace/defer.ts: with a request scope (the Vercel request context's waitUntil) a trace write is handed to the host
 * and the caller goes on at once; without one (tests, scripts) the write is awaited. Never throws either way.
 * recordSafely builds inside its guard, at call time, before handing the write off.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/types";
import { deferTrace, hostWaitUntil } from "@/lib/trace/defer";
import { recordSafely } from "@/lib/trace/record";
import type { TurnRecordWrite } from "@/lib/trace/store";

const CTX = Symbol.for("@vercel/request-context");
const g = globalThis as unknown as Record<symbol, unknown>;

/** A Vercel request context for the test's duration, its waitUntil collecting what it was given. */
function withVercelContext() {
  const kept: Promise<unknown>[] = [];
  g[CTX] = { get: () => ({ waitUntil: (p: Promise<unknown>) => { kept.push(p); } }) };
  return kept;
}

/** A write that finishes only when released. */
function gate() {
  let release!: () => void;
  const done = new Promise<void>((r) => { release = r; });
  return { done, release };
}

afterEach(() => {
  delete g[CTX];
  vi.restoreAllMocks();
});

describe("deferTrace", () => {
  it("no request context (tests, scripts): no host waitUntil; the write is awaited", async () => {
    expect(hostWaitUntil()).toBeNull();
    const order: string[] = [];
    const out = await deferTrace(async () => { await Promise.resolve(); order.push("written"); });
    order.push("returned");
    expect(out).toBe("done");
    expect(order).toEqual(["written", "returned"]);
  });

  it("a Vercel request context: the write starts now, is handed to the host's waitUntil, and the caller does not wait", async () => {
    const kept = withVercelContext();
    expect(hostWaitUntil()).not.toBeNull();
    const w = gate();
    let started = false;
    let finished = false;
    const out = await deferTrace(async () => { started = true; await w.done; finished = true; });
    expect(out).toBe("deferred");
    expect(started).toBe(true);
    expect(finished).toBe(false);
    expect(kept).toHaveLength(1);
    w.release();
    await kept[0];
    expect(finished).toBe(true);
  });

  it("never throws: a failing write logs; awaited it says failed, deferred the host's promise still resolves", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await deferTrace(async () => { throw new Error("db down"); }, null, "turn")).toBe("failed");
    expect(err).toHaveBeenCalledWith("[trace] turn not recorded", expect.any(Error));
    const kept: Promise<unknown>[] = [];
    expect(await deferTrace(async () => { throw new Error("db down"); }, (p) => { kept.push(p); })).toBe("deferred");
    await expect(kept[0]).resolves.toBe("failed");
  });

  it("a waitUntil that throws: the write (already running) is awaited instead, once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const work = vi.fn(async () => undefined);
    expect(await deferTrace(work, () => { throw new Error("no host"); })).toBe("done");
    expect(work).toHaveBeenCalledTimes(1);
  });
});

describe("recordSafely", () => {
  const db = {} as Db;
  const write = { messageId: "m" } as TurnRecordWrite;

  it("builds at call time, inside the guard; a builder that throws is logged and nothing is written", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = vi.fn(async () => undefined);
    expect(await recordSafely(db, () => { throw new Error("bad input"); }, recorder)).toBe(false);
    expect(recorder).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith("[trace] turn not recorded (build failed)", expect.any(Error));
  });

  it("with a request context: built now, written by the host after the caller returned", async () => {
    const kept = withVercelContext();
    let value = "at call time";
    const w = gate();
    const seen: string[] = [];
    const recorder = vi.fn(async (_db: Db, x: TurnRecordWrite) => { await w.done; seen.push(x.messageId); });
    expect(await recordSafely(db, () => ({ ...write, messageId: value }), recorder)).toBe(true);
    value = "changed later";
    expect(seen).toEqual([]);
    w.release();
    await kept[0];
    expect(seen).toEqual(["at call time"]);
  });

  it("without one: awaited; a failing writer gives false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = vi.fn(async () => undefined);
    expect(await recordSafely(db, () => write, recorder)).toBe(true);
    expect(recorder).toHaveBeenCalledTimes(1);
    expect(await recordSafely(db, () => write, async () => { throw new Error("x"); })).toBe(false);
    expect(await recordSafely(db, () => null, recorder)).toBe(false);
  });
});
