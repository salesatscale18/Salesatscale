/**
 * Several recordings at once: the name and date each file starts with (each
 * file-name pattern, day first, the file's own date as the fallback), the
 * per-file checks, the cap and the runner (a failure goes on, the budget stops).
 */
import { describe, expect, it } from "vitest";
import {
  batchCounts, batchFileProblem, batchMeta, batchName, BATCH_MAX_FILES, flaggedLine, capBatch, dateFromFileName, localIsoDate, runRecordingBatch, type BatchDeps, type BatchItem, type BatchRowState,
} from "@/lib/sources/recording-batch";

const LIMITS = { maxBytes: 100 * 1024 * 1024, maxSeconds: 90 * 60 };

describe("a recording's name from its file name", () => {
  it("drops the folder and extension, turns _ and - into spaces, trims, max 200", () => {
    expect(batchName("Call_with-Dana__pricing.amr")).toBe("Call with Dana pricing");
    expect(batchName("C:\\rec\\ dana call .MP3")).toBe("dana call");
    expect(batchName("x".repeat(300) + ".m4a")).toHaveLength(200);
    expect(batchName("____.amr")).toBe("");
  });

  it.each([
    ["Call_2026-12-05_14-30-12.amr", "Call"],
    ["Dana 2026-12-05 pricing.m4a", "Dana pricing"],
    ["record_20261205_143012_Dana.amr", "record Dana"],
    ["record_20261205143012.amr", "record"],
    ["Yossi 05.12.26 9.30 follow up.amr", "Yossi follow up"],
    ["05-12-2026_Dana.wav", "Dana"],
  ])("without the date (and the time after it) read as the call date: %s → %s", (file, name) => {
    expect(batchName(file)).toBe(name);
  });

  it.each([
    ["Call_+972501234567_Dana.amr", "Call Dana"],
    ["Dana 050-123-4567.amr", "Dana"],
    ["+972 50 123 4567 - Dana.m4a", "Dana"],
    ["(03) 555 1234 Yossi.mp3", "Yossi"],
    ["Call@0501234567_20261205_143012.amr", "Call"],
    ["Dana_050.123.4567_2026-12-05.amr", "Dana"],
  ])("without phone numbers: %s → %s", (file, name) => {
    expect(batchName(file)).toBe(name);
  });

  it("keeps short numbers and brackets that are part of the name", () => {
    expect(batchName("Dana (pricing) offer 3.mp3")).toBe("Dana (pricing) offer 3");
    expect(batchName("Office 365 renewal.m4a")).toBe("Office 365 renewal");
  });

  it("nothing left: 'Call <date>', the single flow's default without a file name", () => {
    const noon = new Date(2026, 10, 20, 12).getTime();
    expect(batchMeta({ name: "20261205_143012.amr", lastModified: noon })).toEqual({ name: "Call 2026-12-05", date: "2026-12-05", dateFrom: "name" });
    expect(batchMeta({ name: "+972501234567.amr", lastModified: noon })).toEqual({ name: "Call 2026-11-20", date: "2026-11-20", dateFrom: "file" });
  });
});

describe("a recording's date from its file name", () => {
  it.each([
    ["Call_2026-12-05_14-30-12.amr", "2026-12-05"],
    ["2026_12_05 Dana.m4a", "2026-12-05"],
    ["rec 2026.12.5.mp3", "2026-12-05"],
    ["Call@20261205_143012.amr", "2026-12-05"],
    ["record_20261205143012.amr", "2026-12-05"],
    ["20261205.mp3", "2026-12-05"],
    ["Dana 05-12-2026 14.30.amr", "2026-12-05"],
    ["Dana 05.12.2026.amr", "2026-12-05"],
    ["05_12_2026_call.wav", "2026-12-05"],
    ["Dana 05.12.26.amr", "2026-12-05"],
    ["Dana 5-12-26 9-30.amr", "2026-12-05"],
  ])("%s → %s", (name, iso) => {
    expect(dateFromFileName(name)).toBe(iso);
  });

  it("day first when ambiguous: 03-04-2026 is 3 April", () => {
    expect(dateFromFileName("call 03-04-2026.amr")).toBe("2026-04-03");
    // Month first cannot be: 12-25-2026 is no date (no month 25).
    expect(dateFromFileName("call 12-25-2026.amr")).toBeNull();
  });

  it("no date: phone numbers, impossible dates, plain names", () => {
    expect(dateFromFileName("Call +972 0501234567.amr")).toBeNull();
    expect(dateFromFileName("Call 0520261205.amr")).toBeNull();
    expect(dateFromFileName("2026-02-30.amr")).toBeNull();
    expect(dateFromFileName("Dana pricing.amr")).toBeNull();
    expect(dateFromFileName("1999-12-05.amr")).toBeNull();
    // The extension is not read as part of a date.
    expect(dateFromFileName("call.3gp")).toBeNull();
  });

  it("falls back to the file's own date, marked as such", () => {
    const noon = new Date(2026, 10, 20, 12, 0, 0).getTime();
    expect(localIsoDate(noon)).toBe("2026-11-20");
    expect(batchMeta({ name: "Dana pricing.amr", lastModified: noon })).toEqual({ name: "Dana pricing", date: "2026-11-20", dateFrom: "file" });
    expect(batchMeta({ name: "Call_20261205_1430.amr", lastModified: noon })).toEqual({ name: "Call", date: "2026-12-05", dateFrom: "name" });
  });
});

describe("batch checks", () => {
  it("marks one file's problem without looking at the others", () => {
    expect(batchFileProblem({ name: "a.amr", size: 1000 }, 60, LIMITS)).toBeNull();
    expect(batchFileProblem({ name: "a.pdf", size: 1000 }, null, LIMITS)).toBe("This file type can't be added.");
    expect(batchFileProblem({ name: "a.amr", size: 1000 }, null, LIMITS, true)).toBe("Not a readable AMR recording.");
    expect(batchFileProblem({ name: "a.mp3", size: 0 }, null, LIMITS)).toBe("The file is empty.");
    expect(batchFileProblem({ name: "a.mp3", size: LIMITS.maxBytes + 1 }, null, LIMITS)).toBe("Larger than 100 MB.");
    expect(batchFileProblem({ name: "a.mp3", size: 1000 }, 90 * 60 + 1, LIMITS)).toBe("Longer than 90 minutes.");
    // Length unknown (the browser could not read it): allowed, the server checks again.
    expect(batchFileProblem({ name: "a.3gp", size: 1000 }, null, LIMITS)).toBeNull();
  });

  it(`lists at most ${BATCH_MAX_FILES} files`, () => {
    expect(BATCH_MAX_FILES).toBe(20);
    expect(capBatch(Array.from({ length: 23 }, (_, i) => i))).toEqual({ files: Array.from({ length: 20 }, (_, i) => i), dropped: 3 });
    expect(capBatch([1, 2])).toEqual({ files: [1, 2], dropped: 0 });
  });
});

describe("the batch runner", () => {
  const items = (n: number): BatchItem[] => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, title: `Call ${i}`, callDate: "2026-12-05", seconds: 60, fileName: `c${i}.amr`, size: 100 }));

  function deps(over: Partial<BatchDeps> = {}) {
    const log: string[] = [];
    const d: BatchDeps = {
      async start(item) { log.push(`start ${item.key}`); return { error: null, sourceId: `s-${item.key}`, pathname: `p/${item.key}` }; },
      async upload(item, _s, onProgress) { log.push(`upload ${item.key}`); onProgress(50); onProgress(100); },
      async finish(id) { log.push(`finish ${id}`); return { error: null }; },
      ...over,
    };
    return { d, log };
  }

  it("uploads one after another, with progress, and reports the count", async () => {
    const { d, log } = deps();
    const states: [string, BatchRowState][] = [];
    const r = await runRecordingBatch(items(2), d, { update: (k, s) => states.push([k, s]) });
    expect(r).toEqual({ added: 2, failed: 0, stopped: null });
    expect(log).toEqual(["start k0", "upload k0", "finish s-k0", "start k1", "upload k1", "finish s-k1"]);
    expect(states.filter(([k]) => k === "k0").map(([, s]) => s)).toEqual([
      { state: "uploading", percent: 0 }, { state: "uploading", percent: 50 }, { state: "uploading", percent: 100 }, { state: "done", sourceId: "s-k0" },
    ]);
  });

  it("a failure marks its row and the rest go on; a call made before a failed upload is kept for the retry", async () => {
    const started = new Map<string, unknown>();
    const { d } = deps({
      async upload(item) { if (item.key === "k1") throw new Error("network"); },
      async finish(id) { return id === "s-k2" ? { error: "The upload did not finish. Delete this call and upload the recording again." } : { error: null }; },
    });
    const last = new Map<string, BatchRowState>();
    const r = await runRecordingBatch(items(4), d, { update: (k, s) => last.set(k, s), started: (k, s) => started.set(k, s) }, "Upload failed.");
    expect(r).toEqual({ added: 2, failed: 2, stopped: null });
    expect(last.get("k1")).toEqual({ state: "failed", error: "Upload failed." });
    expect(last.get("k2")).toMatchObject({ state: "failed", error: expect.stringMatching(/did not finish/) });
    expect(last.get("k3")).toEqual({ state: "done", sourceId: "s-k3" });
    expect(started.get("k1")).toEqual({ sourceId: "s-k1", pathname: "p/k1" });
    expect(started.get("k2")).toBeUndefined();
    // Trying k1 again reuses its call: no second start.
    const again = deps();
    await runRecordingBatch([{ ...items(2)[1], started: { sourceId: "s-k1", pathname: "p/k1" } }], again.d, { update: () => undefined });
    expect(again.log).toEqual(["upload k1", "finish s-k1"]);
  });

  it("the setup budget running out stops the batch with its message; the rest stay waiting", async () => {
    let n = 0;
    const { d, log } = deps({
      async start(item) { n++; return n === 2 ? { error: "This month's setup AI budget is used up.", stop: true } : { error: null, sourceId: `s-${item.key}`, pathname: `p/${item.key}` }; },
    });
    const last = new Map<string, BatchRowState>();
    const r = await runRecordingBatch(items(3), d, { update: (k, s) => last.set(k, s) });
    expect(r).toEqual({ added: 1, failed: 0, stopped: "This month's setup AI budget is used up." });
    expect(last.get("k1")).toEqual({ state: "waiting" });
    expect(last.has("k2")).toBe(false);
    expect(log).not.toContain("upload k1");
  });
});

describe("the batch's counts (UX review)", () => {
  const row = (problem: string | null, state: BatchRowState["state"] = "waiting") => ({
    problem, status: (state === "done" ? { state, sourceId: "s" } : state === "failed" ? { state, error: "x" } : state === "uploading" ? { state, percent: 0 } : { state }) as BatchRowState,
  });

  it("the button counts only the valid rows still to send; flagged rows are counted apart and never block them", () => {
    expect(batchCounts([row(null), row(null), row("Larger than 100 MB."), row("The file is empty.")])).toEqual({ toSend: 2, flagged: 2 });
    expect(batchCounts([row(null, "done"), row(null, "failed"), row(null), row("Not a readable AMR recording.")])).toEqual({ toSend: 2, flagged: 1 });
    expect(batchCounts([row("This file type can't be added."), row("Longer than 90 minutes.")])).toEqual({ toSend: 0, flagged: 2 });
    expect(batchCounts([])).toEqual({ toSend: 0, flagged: 0 });
  });

  it("one line for the flagged files, singular for one, none when all are valid", () => {
    expect(flaggedLine(0)).toBeNull();
    expect(flaggedLine(1)).toBe("1 file can't be added");
    expect(flaggedLine(3)).toBe("3 files can't be added");
  });
});
