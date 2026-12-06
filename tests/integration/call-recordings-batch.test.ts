/**
 * Several call recordings in one go, through the single-recording server
 * path (startCallRecording → upload → finishCallRecording) per file: N calls
 * with the names and dates from their rows and the rep for all; one failing
 * in the middle does not stop the rest; the setup budget stops the batch; an
 * AMR file is transcribed as 3GP (scripted transcriber: no network, no spend).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { accountMembers, auditLog, pipelineRuns, sources, users, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { TRANSCRIPTION_USAGE_ACTION } from "@/lib/ai/usage";
import { batchMeta, runRecordingBatch, type BatchDeps, type BatchItem } from "@/lib/sources/recording-batch";
import {
  finishCallRecording, recordingOf, SetupBudgetExceeded, startCallRecording, transcribeRecording, type RecordingStore,
} from "@/lib/sources/recording-service";
import { deleteSource, getSource, SourceInputError } from "@/lib/sources/service";
import { ScriptedTranscriber } from "@/lib/sources/transcriber";
import { createTestDb, type TestDb } from "../helpers/db";

const ENV = { VERCEL_ENV: "production", BLOB_READ_WRITE_TOKEN: "test-token" };

function fakeStore() {
  const files = new Map<string, Uint8Array>();
  const store: RecordingStore = {
    async head(path) { const f = files.get(path); return f ? { size: f.byteLength, contentType: "audio/amr" } : null; },
    async bytes(path) { return files.get(path) ?? null; },
    async stream() { return null; },
    async del(path) { files.delete(path); },
  };
  return { store, files };
}

/** An AMR-NB file of `frames` 12.2 kbit/s frames (20 ms each). */
function amrNb(frames: number): Uint8Array {
  const out: number[] = [...new TextEncoder().encode("#!AMR\n")];
  for (let i = 0; i < frames; i++) { out.push(0x3c); for (let j = 1; j < 32; j++) out.push(j); }
  return new Uint8Array(out);
}

describe("several call recordings at once", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let actor: Actor;
  let acc: string;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-batch", email: "batch@p.test", firstName: "B", role: "user" }).returning();
    actor = { userId: me.id, actingAs: false };
    const p = parseCreateAccount({ tradeName: "Batchco", market: "IL", languages: ["he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "batchco@x.test" });
    if (!p.ok) throw new Error(JSON.stringify(p.errors));
    const { account } = await createAccount(db, actor, p.value);
    await db.insert(accountMembers).values({ accountId: account.id, userId: me.id, role: "seller_admin" });
    acc = account.id;
  });
  afterAll(async () => t.close());
  afterEach(async () => {
    for (const s of await db.select().from(sources).where(eq(sources.accountId, acc))) await deleteSource(db, acc, s.id, { store: null });
    await db.delete(auditLog).where(eq(auditLog.accountId, acc));
  });

  /** The form's wiring, with the server functions in place of the actions and the fake store in place of Blob. */
  function wiring(
    f: ReturnType<typeof fakeStore>, bytes: Map<string, Uint8Array>, opts: { failUpload?: string; rep?: string; beforeStart?: (key: string) => Promise<void> } = {},
  ): BatchDeps {
    return {
      async start(item) {
        await opts.beforeStart?.(item.key);
        try {
          const { source, pathname } = await startCallRecording(db, actor, acc, {
            title: item.title, rep: opts.rep ?? "", callDate: item.callDate, consent: true, fileName: item.fileName, size: item.size, durationSec: item.seconds ?? 0,
          }, { store: f.store, env: ENV });
          return { error: null, sourceId: source.id, pathname };
        } catch (e) {
          if (!(e instanceof SourceInputError)) throw e;
          return { error: e.message, ...(e instanceof SetupBudgetExceeded ? { stop: true } : {}) };
        }
      },
      async upload(item, started, onProgress) {
        if (item.key === opts.failUpload) throw new Error("network");
        f.files.set(started.pathname, bytes.get(item.key)!);
        onProgress(100);
      },
      async finish(sourceId) {
        try {
          await finishCallRecording(db, acc, sourceId, { store: f.store, env: ENV });
          return { error: null };
        } catch (e) {
          return { error: (e as Error).message };
        }
      },
    };
  }

  const files = [
    { name: "Call_2026-12-01_10-00-00.amr", lastModified: Date.UTC(2026, 11, 3, 12) },
    { name: "Dana pricing.amr", lastModified: new Date(2026, 10, 20, 12).getTime() },
    { name: "record_20261128_0930.amr", lastModified: Date.UTC(2026, 11, 3, 12) },
    { name: "Yossi 27.11.26.amr", lastModified: Date.UTC(2026, 11, 3, 12) },
  ];
  const items = (): BatchItem[] => files.map((file, i) => {
    const m = batchMeta(file);
    return { key: `k${i}`, title: m.name, callDate: m.date, seconds: 2, fileName: file.name, size: amrNb(100).byteLength };
  });

  it("creates one call per file with its row's name and date, and the rep for all", async () => {
    const f = fakeStore();
    const bytes = new Map(items().map((it) => [it.key, amrNb(100)]));
    const r = await runRecordingBatch(items(), wiring(f, bytes, { rep: "Noa" }), { update: () => undefined });
    expect(r).toEqual({ added: 4, failed: 0, stopped: null });
    const rows = (await db.select().from(sources).where(eq(sources.accountId, acc))).sort((a, b) => a.title.localeCompare(b.title));
    expect(rows.map((s) => [s.title, s.origin.callDate, s.origin.rep, recordingOf(s.origin)?.state, recordingOf(s.origin)?.contentType])).toEqual([
      ["Call 2026 12 01 10 00 00", "2026-12-01", "Noa", "transcribing", "audio/amr"],
      ["Dana pricing", "2026-11-20", "Noa", "transcribing", "audio/amr"],
      ["record 20261128 0930", "2026-11-28", "Noa", "transcribing", "audio/amr"],
      ["Yossi 27.11.26", "2026-11-27", "Noa", "transcribing", "audio/amr"],
    ]);
    expect(rows.every((s) => s.origin.consentConfirmed === true)).toBe(true);
  });

  it("one failing in the middle: the others are added, the failed one can be tried again without a second call", async () => {
    const f = fakeStore();
    const bytes = new Map(items().map((it) => [it.key, amrNb(100)]));
    const startedOf = new Map<string, { sourceId: string; pathname: string } | undefined>();
    const states = new Map<string, string>();
    const r = await runRecordingBatch(items(), wiring(f, bytes, { failUpload: "k1" }), { update: (k, s) => states.set(k, s.state), started: (k, s) => startedOf.set(k, s) });
    expect(r).toEqual({ added: 3, failed: 1, stopped: null });
    expect([...states.entries()]).toEqual([["k0", "done"], ["k1", "failed"], ["k2", "done"], ["k3", "done"]]);
    expect(await db.select().from(sources).where(eq(sources.accountId, acc))).toHaveLength(4);
    // Try again: the same call is uploaded to, not a new one.
    const retry = await runRecordingBatch([{ ...items()[1], started: startedOf.get("k1") }], wiring(f, bytes), { update: (k, s) => states.set(k, s.state) });
    expect(retry).toEqual({ added: 1, failed: 0, stopped: null });
    const all = await db.select().from(sources).where(eq(sources.accountId, acc));
    expect(all).toHaveLength(4);
    expect(all.map((s) => recordingOf(s.origin)?.state)).toEqual(["transcribing", "transcribing", "transcribing", "transcribing"]);
  });

  it("the setup budget used up during the batch stops it with the usual message; the rest are not tried", async () => {
    const f = fakeStore();
    const bytes = new Map(items().map((it) => [it.key, amrNb(100)]));
    const runId = crypto.randomUUID();
    const states = new Map<string, string>();
    // After the first call, an analysis run uses up the $15 setup budget.
    const r = await runRecordingBatch(items(), wiring(f, bytes, {
      beforeStart: async (key) => {
        if (key === "k1") await db.insert(pipelineRuns).values({ id: runId, accountId: acc, kind: "facts", status: "done", model: "claude-opus-5-5", usage: { input: 0, output: 750_000, cacheRead: 0, cacheWrite: 0 } });
      },
    }), { update: (k, s) => states.set(k, s.state) });
    await db.delete(pipelineRuns).where(eq(pipelineRuns.id, runId));
    expect(r).toEqual({ added: 1, failed: 0, stopped: "This month's setup AI budget of $15.00 is used up, so the recording cannot be transcribed. Try again next month." });
    expect([...states.entries()]).toEqual([["k0", "done"], ["k1", "waiting"]]);
    expect(await db.select().from(sources).where(eq(sources.accountId, acc))).toHaveLength(1);
  });

  it("an AMR recording is transcribed as 3GP and billed by its frames", async () => {
    const f = fakeStore();
    const bytes = new Map([["k0", amrNb(3000)]]);
    await runRecordingBatch([{ ...items()[0], seconds: 60 }], wiring(f, bytes), { update: () => undefined });
    const [src] = await db.select().from(sources).where(eq(sources.accountId, acc));
    const transcriber = new ScriptedTranscriber([{ text: "Hello there.", segments: [{ text: "Hello there.", startSecond: 0, endSecond: 2 }] }]);
    const done = await transcribeRecording(db, acc, src.id, { transcriber, store: f.store, env: ENV });
    expect(recordingOf(done?.origin)?.state).toBe("ready");
    expect(transcriber.requests[0].mediaType).toBe("audio/3gpp");
    expect(String.fromCharCode(...transcriber.requests[0].audio.subarray(4, 8))).toBe("ftyp");
    expect(recordingOf(done?.origin)?.audioSec).toBe(60);
    const [usage] = await db.select().from(auditLog).where(eq(auditLog.action, TRANSCRIPTION_USAGE_ACTION));
    expect(usage.details).toMatchObject({ audioSeconds: 60 });
    expect((await getSource(db, acc, src.id))?.status).not.toBe("failed");
  });

  it("an .amr file that is not AMR fails with a clear reason and no model call", async () => {
    const f = fakeStore();
    const bytes = new Map([["k0", new TextEncoder().encode("not audio at all")]]);
    await runRecordingBatch([items()[0]], wiring(f, bytes), { update: () => undefined });
    const [src] = await db.select().from(sources).where(eq(sources.accountId, acc));
    const transcriber = new ScriptedTranscriber([]);
    const done = await transcribeRecording(db, acc, src.id, { transcriber, store: f.store, env: ENV });
    expect(done?.status).toBe("failed");
    expect(recordingOf(done?.origin)?.error).toMatch(/not a readable AMR recording/);
    expect(transcriber.requests).toHaveLength(0);
  });
});
