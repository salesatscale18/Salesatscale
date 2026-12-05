/**
 * Call recordings: upload checks (role, type, size, length, Preview), consent,
 * rename, the play route's membership check, transcription (scripted
 * transcriber: no network, no spend) into masked sections the analysis reads,
 * failure and Retry, the spend guards, the cost record, who is the rep, and
 * delete removing the kept recording.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { accountMembers, auditLog, pipelineRuns, sellerAccounts, sources, users, type User } from "@/db/schema";
import type { Actor } from "@/lib/accounts/audit";
import { parseCreateAccount } from "@/lib/accounts/rules";
import { createAccount } from "@/lib/accounts/service";
import { aiUsageThisMonth, setupUsageThisMonth, TRANSCRIPTION_USAGE_ACTION } from "@/lib/ai/usage";
import { loadCorpusSources } from "@/lib/pipeline/service";
import type { FileStore } from "@/lib/sources/blob";
import type { TranscriptionOutput } from "@/lib/sources/recording";
import {
  finishCallRecording, recordingLimits, recordingOf, retryRecording, setRepSpeaker, startCallRecording, transcribeRecording, type RecordingStore,
} from "@/lib/sources/recording-service";
import { playRecording, recordingUploadGrant, transcriptDownload } from "@/lib/sources/recording-routes";
import { deleteSource, getSource, listSections, renameSource } from "@/lib/sources/service";
import { ScriptedTranscriber } from "@/lib/sources/transcriber";
import { createTestDb, type TestDb } from "../helpers/db";

const ENV = { VERCEL_ENV: "production", BLOB_READ_WRITE_TOKEN: "test-token" };
const PREVIEW = { VERCEL_ENV: "preview", BLOB_READ_WRITE_TOKEN: "test-token" };

/** An in-memory recording store (and the same files through blob.ts's FileStore for delete). */
function fakeStore() {
  const files = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const store: RecordingStore = {
    async head(path) { calls.push(`head ${path}`); const f = files.get(path); return f ? { size: f.byteLength, contentType: "audio/mpeg" } : null; },
    async bytes(path) { calls.push(`bytes ${path}`); return files.get(path) ?? null; },
    async stream(path, range) {
      calls.push(`stream ${path} ${range ?? ""}`);
      const f = files.get(path);
      if (!f) return null;
      const m = range?.match(/^bytes=(\d+)-(\d*)$/);
      const from = m ? Number(m[1]) : 0;
      const to = m && m[2] ? Number(m[2]) : f.byteLength - 1;
      const part = f.slice(from, to + 1);
      return {
        body: new Response(part).body!, status: m ? 206 : 200,
        headers: { contentType: "audio/mpeg", contentLength: String(part.byteLength), contentRange: m ? `bytes ${from}-${to}/${f.byteLength}` : null },
      };
    },
    async del(path) { calls.push(`del ${path}`); files.delete(path); },
  };
  const fileStore: FileStore = {
    async put(path, bytes) { files.set(path, bytes); },
    async get(path) { return files.get(path) ?? null; },
    async del(path) { calls.push(`del ${path}`); files.delete(path); },
  };
  return { store, fileStore, files, calls };
}

/** A diarized result as the provider body carries it: words with speaker ids and spacing tokens. */
function diarized(): TranscriptionOutput {
  const w = (text: string, start: number, speaker: string) => ({ text, start, end: start + 0.4, speaker_id: speaker, type: "word" });
  const sp = (start: number, speaker: string) => ({ text: " ", start, end: start, speaker_id: speaker, type: "spacing" });
  return {
    text: "Hi, thanks for calling. My number is 052-123-4567. It is too expensive.",
    segments: [],
    durationInSeconds: 720,
    language: "en",
    raw: {
      body: [{
        text: "…",
        providerMetadata: {
          elevenlabs: {
            words: [
              w("Hi,", 0.5, "speaker_0"), sp(0.9, "speaker_0"), w("thanks", 1, "speaker_0"), sp(1.4, "speaker_0"), w("for", 1.5, "speaker_0"), sp(1.9, "speaker_0"), w("calling.", 2, "speaker_0"),
              sp(2.4, "speaker_1"), w("My", 5, "speaker_1"), sp(5.3, "speaker_1"), w("number", 5.4, "speaker_1"), sp(5.8, "speaker_1"), w("is", 6, "speaker_1"), sp(6.2, "speaker_1"), w("052-123-4567.", 6.3, "speaker_1"),
              sp(7, "speaker_1"), w("It", 65, "speaker_1"), sp(65.2, "speaker_1"), w("is", 65.3, "speaker_1"), sp(65.5, "speaker_1"), w("too", 65.6, "speaker_1"), sp(65.8, "speaker_1"), w("expensive.", 66, "speaker_1"),
            ],
          },
        },
      }],
    },
  };
}

describe("call recordings", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let db: TestDb;
  let me: User;
  let other: User;
  let actor: Actor;
  let acc: string;
  let slug: string;
  let otherSlug: string;

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    [me] = await db.insert(users).values({ clerkId: "u-rec", email: "rec@p.test", firstName: "R", role: "user" }).returning();
    [other] = await db.insert(users).values({ clerkId: "u-rec2", email: "rec2@p.test", firstName: "O", role: "user" }).returning();
    actor = { userId: me.id, actingAs: false };
    const mk = async (name: string, owner: User) => {
      const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: `${name}@x.test` });
      if (!p.ok) throw new Error(JSON.stringify(p.errors));
      const { account } = await createAccount(db, { userId: owner.id, actingAs: false }, p.value);
      await db.insert(accountMembers).values({ accountId: account.id, userId: owner.id, role: "seller_admin" });
      return account;
    };
    const a = await mk("Recco", me);
    const b = await mk("Otherco", other);
    acc = a.id; slug = a.slug; otherSlug = b.slug;
  });
  afterAll(async () => t.close());
  afterEach(() => { delete process.env.AI_PLATFORM_MONTHLY_BUDGET_USD; });

  const input = (over: Record<string, unknown> = {}) => ({ title: "", consent: true, fileName: "Dana call.mp3", size: 3_000_000, durationSec: 720, ...over });

  /** Starts a call and "uploads" the file into the fake store. */
  async function uploaded(f: ReturnType<typeof fakeStore>, over: Record<string, unknown> = {}) {
    const { source, pathname } = await startCallRecording(db, actor, acc, input(over), { store: f.store, env: ENV });
    f.files.set(pathname, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    await finishCallRecording(db, acc, source.id, { store: f.store, env: ENV });
    return { id: source.id, pathname };
  }

  describe("upload checks", () => {
    it("needs the consent tick", async () => {
      const f = fakeStore();
      await expect(startCallRecording(db, actor, acc, input({ consent: false }), { store: f.store, env: ENV })).rejects.toThrow(/Confirm that you may use/);
    });

    it("refuses other file types, files over 100 MB, recordings over 90 minutes, and empty files", async () => {
      const f = fakeStore();
      const deps = { store: f.store, env: ENV };
      await expect(startCallRecording(db, actor, acc, input({ fileName: "notes.exe" }), deps)).rejects.toThrow(/MP3, M4A, WAV/);
      await expect(startCallRecording(db, actor, acc, input({ size: 100 * 1024 * 1024 + 1 }), deps)).rejects.toThrow(/larger than 100 MB/);
      await expect(startCallRecording(db, actor, acc, input({ durationSec: 90 * 60 + 1 }), deps)).rejects.toThrow(/longer than 90 minutes/);
      await expect(startCallRecording(db, actor, acc, input({ size: 0 }), deps)).rejects.toThrow(/empty/);
      for (const name of ["a.m4a", "b.wav", "c.webm", "d.ogg", "e.mp4"]) {
        const { source } = await startCallRecording(db, actor, acc, input({ fileName: name }), deps);
        expect(recordingOf(source.origin)?.state).toBe("uploading");
        await deleteSource(db, acc, source.id, { store: null });
      }
    });

    it("refuses on Preview and without a file store, with a clear message", async () => {
      const f = fakeStore();
      await expect(startCallRecording(db, actor, acc, input(), { store: f.store, env: PREVIEW })).rejects.toThrow(/Preview deployment/);
      await expect(startCallRecording(db, actor, acc, input(), { store: null, env: { VERCEL_ENV: "production" } })).rejects.toThrow(/not set up/);
      expect(recordingLimits(PREVIEW).blockedReason).toMatch(/Preview/);
      expect(recordingLimits(ENV)).toMatchObject({ blockedReason: null, maxBytes: 100 * 1024 * 1024, maxSeconds: 5400 });
    });

    it("the upload token: members only, the given path only, recording types and 100 MB, never on Preview", async () => {
      const f = fakeStore();
      const { source, pathname } = await startCallRecording(db, actor, acc, input(), { store: f.store, env: ENV });
      expect(pathname).toBe(`sources/production/${acc}/${source.id}/Dana_call.mp3`);
      const payload = JSON.stringify({ sourceId: source.id });
      const grant = await recordingUploadGrant(db, me, slug, pathname, payload, { env: ENV });
      expect(grant.maximumSizeInBytes).toBe(100 * 1024 * 1024);
      expect(grant.allowedContentTypes).toEqual(expect.arrayContaining(["audio/mpeg", "audio/mp4", "audio/wav", "audio/webm", "audio/ogg", "video/mp4"]));
      expect(grant.allowedContentTypes).not.toContain("application/pdf");
      // Another account's member, nobody signed in, a wrong path, an unknown source, Preview.
      await expect(recordingUploadGrant(db, other, slug, pathname, payload, { env: ENV })).rejects.toThrow(/not allowed/);
      await expect(recordingUploadGrant(db, null, slug, pathname, payload, { env: ENV })).rejects.toThrow(/not allowed/);
      await expect(recordingUploadGrant(db, other, otherSlug, pathname, payload, { env: ENV })).rejects.toThrow(/not expected/);
      await expect(recordingUploadGrant(db, me, slug, `${pathname}.x`, payload, { env: ENV })).rejects.toThrow(/not expected/);
      await expect(recordingUploadGrant(db, me, slug, pathname, JSON.stringify({ sourceId: crypto.randomUUID() }), { env: ENV })).rejects.toThrow(/not expected/);
      await expect(recordingUploadGrant(db, me, slug, pathname, payload, { env: PREVIEW })).rejects.toThrow(/Preview/);
      await deleteSource(db, acc, source.id, { store: null });
    });

    it("finishing without the file fails the call (with Retry not offered: upload again)", async () => {
      const f = fakeStore();
      const { source } = await startCallRecording(db, actor, acc, input(), { store: f.store, env: ENV });
      await expect(finishCallRecording(db, acc, source.id, { store: f.store, env: ENV })).rejects.toThrow(/did not finish/);
      const s = (await getSource(db, acc, source.id))!;
      expect(s.status).toBe("failed");
      expect(await retryRecording(db, acc, s.id)).toBe(false);
      await deleteSource(db, acc, source.id, { store: null });
    });
  });

  it("names a call after the file, or 'Call <date>' without one, and renames any source", async () => {
    const f = fakeStore();
    const { source } = await startCallRecording(db, actor, acc, input(), { store: f.store, env: ENV });
    expect(source.title).toBe("Dana call.mp3");
    const typed = await startCallRecording(db, actor, acc, input({ title: "Discovery with Tamar" }), { store: f.store, env: ENV });
    expect(typed.source.title).toBe("Discovery with Tamar");
    const renamed = await renameSource(db, acc, source.id, "  Dana — pricing call ");
    expect(renamed?.title).toBe("Dana — pricing call");
    await expect(renameSource(db, acc, source.id, "   ")).rejects.toThrow(/name/);
    // Another account cannot rename it.
    const [otherAcc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.slug, otherSlug));
    expect(await renameSource(db, otherAcc.id, source.id, "x")).toBeNull();
    for (const id of [source.id, typed.source.id]) await deleteSource(db, acc, id, { store: null });
  });

  it("transcribes into masked Rep/Buyer sections with times, ready for the analysis, and records the cost", async () => {
    const f = fakeStore();
    const { id } = await uploaded(f);
    expect(recordingOf((await getSource(db, acc, id))!.origin)?.state).toBe("transcribing");
    const tr = new ScriptedTranscriber([diarized()]);
    const s = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV, languages: ["he"], actor }))!;
    expect(tr.requests).toHaveLength(1);
    expect(tr.requests[0]).toMatchObject({ model: "elevenlabs/scribe-v2", mediaType: "audio/mpeg", language: "he" });
    expect(s.status).toBe("ready");
    expect(s.textHash).toBeNull();
    const rec = recordingOf(s.origin)!;
    expect(rec).toMatchObject({ state: "ready", speakers: 2, rep: 0, audioSec: 720, model: "elevenlabs/scribe-v2" });
    // 720 s x $0.000061112 = $0.044 = 44,001 micros.
    expect(rec.costMicros).toBe(44001);
    expect(s.origin.durationSec).toBe(720);
    const secs = await listSections(db, acc, id);
    expect(secs.map((x) => [x.locator, x.heading])).toEqual([["00:00", "Rep"], ["00:05", "Buyer"]]);
    expect(secs[0].text).toBe("Hi, thanks for calling.");
    expect(secs[1].text).toContain("[phone]");
    expect(secs[1].text).not.toContain("4567");
    // The analysis reads it like a typed transcript (ready, needs analysis).
    const corpus = await loadCorpusSources(db, acc);
    expect(corpus.find((c) => c.id === id)?.changed).toBe(true);
    // The cost counts in the account's setup spend (its own budget), not in the spend cap for seller traffic.
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, acc), eq(auditLog.action, TRANSCRIPTION_USAGE_ACTION), eq(auditLog.targetId, id)));
    expect(audit.details).toMatchObject({ model: "elevenlabs/scribe-v2", audioSeconds: 720, costMicros: 44001 });
    const usage = await setupUsageThisMonth(db, acc);
    expect(usage.byModel.find((m) => m.model === "elevenlabs/scribe-v2")).toMatchObject({ calls: 1, costMicros: 44001 });
    expect((await aiUsageThisMonth(db, acc)).byModel.find((m) => m.model === "elevenlabs/scribe-v2")).toBeUndefined();
    // The transcript downloads as TXT, for members only.
    const txt = await transcriptDownload(db, me, slug, id);
    expect(txt.status).toBe(200);
    expect(txt.headers.get("content-type")).toContain("text/plain");
    expect(await txt.text()).toBe("00:00 Rep: Hi, thanks for calling.\n00:05 Buyer: My number is [phone]. It is too expensive.\n");
    expect((await transcriptDownload(db, other, slug, id)).status).toBe(404);

    // The owner says the other speaker is the rep: the lines are relabelled.
    await setRepSpeaker(db, acc, id, 1);
    const swapped = await listSections(db, acc, id);
    expect(swapped.map((x) => x.heading)).toEqual(["Buyer", "Rep"]);
    expect(recordingOf((await getSource(db, acc, id))!.origin)?.rep).toBe(1);
    expect(await setRepSpeaker(db, acc, id, 5)).toBeNull();
    await deleteSource(db, acc, id, { store: f.fileStore });
  });

  it("without speaker labels: lines with times only, no rep to choose", async () => {
    const f = fakeStore();
    const { id } = await uploaded(f);
    const tr = new ScriptedTranscriber([{ text: "Hello there. Price is fine.", segments: [{ text: "Hello there.", startSecond: 1, endSecond: 2 }, { text: "Price is fine.", startSecond: 75, endSecond: 77 }], durationInSeconds: 80 }]);
    const s = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV, languages: ["he", "en"] }))!;
    expect(tr.requests[0].language).toBeNull();
    expect(recordingOf(s.origin)).toMatchObject({ state: "ready", speakers: 0, rep: null });
    expect((await listSections(db, acc, id)).map((x) => [x.locator, x.heading, x.text])).toEqual([["00:01", null, "Hello there."], ["01:15", null, "Price is fine."]]);
    expect(await setRepSpeaker(db, acc, id, 0)).toBeNull();
    await deleteSource(db, acc, id, { store: f.fileStore });
  });

  it("a failed transcription shows the reason; Retry sends it again", async () => {
    const f = fakeStore();
    const { id } = await uploaded(f);
    const tr = new ScriptedTranscriber([new Error("Gateway: 503 overloaded"), diarized()]);
    const failed = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV }))!;
    expect(failed.status).toBe("failed");
    expect(recordingOf(failed.origin)).toMatchObject({ state: "failed" });
    expect(recordingOf(failed.origin)?.error).toMatch(/could not transcribe.*503 overloaded/);
    expect(failed.problems[0].fix).toMatch(/Retry/);
    // Nothing is charged for a failed call.
    const before = (await db.select().from(auditLog).where(and(eq(auditLog.action, TRANSCRIPTION_USAGE_ACTION), eq(auditLog.targetId, id)))).length;
    expect(before).toBe(0);
    expect(await retryRecording(db, acc, id)).toBe(true);
    const again = (await getSource(db, acc, id))!;
    expect(again.status).toBe("processing");
    expect(again.problems).toEqual([]);
    const ok = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV }))!;
    expect(ok.status).toBe("ready");
    expect(await retryRecording(db, acc, id)).toBe(false);
    await deleteSource(db, acc, id, { store: f.fileStore });
  });

  it("spend guards: no upload and no model call over the setup budget (the spend cap does not stop it); the platform budget stops the call", async () => {
    const f = fakeStore();
    const { id } = await uploaded(f);
    // Platform budget (AI_PLATFORM_MONTHLY_BUDGET_USD) used up: budgetGuarded refuses before the model.
    process.env.AI_PLATFORM_MONTHLY_BUDGET_USD = "0";
    const tr = new ScriptedTranscriber([diarized()]);
    const s = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV }))!;
    expect(tr.requests).toHaveLength(0);
    expect(s.status).toBe("failed");
    expect(recordingOf(s.origin)?.error).toMatch(/platform's monthly AI budget/);
    delete process.env.AI_PLATFORM_MONTHLY_BUDGET_USD;
    // The spend cap (seller traffic) at 0 does not stop setup work: a new upload still starts.
    await db.update(sellerAccounts).set({ monthlySpendCapMinor: 0 }).where(eq(sellerAccounts.id, acc));
    const started = await startCallRecording(db, actor, acc, input(), { store: f.store, env: ENV });
    await deleteSource(db, acc, started.source.id, { store: f.fileStore });
    await db.update(sellerAccounts).set({ monthlySpendCapMinor: 10_000 }).where(eq(sellerAccounts.id, acc));
    // The setup budget used up ($15: a 750k-output Opus analysis run this month): transcription and new uploads are refused.
    const runId = crypto.randomUUID();
    await db.insert(pipelineRuns).values({ id: runId, accountId: acc, kind: "facts", status: "done", model: "claude-opus-5-5", usage: { input: 0, output: 750_000, cacheRead: 0, cacheWrite: 0 } });
    const refusal = "This month's setup AI budget of $15.00 is used up, so the recording cannot be transcribed. Try again next month.";
    await retryRecording(db, acc, id);
    const capped = (await transcribeRecording(db, acc, id, { transcriber: tr, store: f.store, env: ENV }))!;
    expect(tr.requests).toHaveLength(0);
    expect(capped.status).toBe("failed");
    expect(recordingOf(capped.origin)?.error).toBe(refusal);
    await expect(startCallRecording(db, actor, acc, input(), { store: f.store, env: ENV })).rejects.toThrow(refusal);
    await db.delete(pipelineRuns).where(eq(pipelineRuns.id, runId));
    await deleteSource(db, acc, id, { store: f.fileStore });
  });

  it("plays the recording to members only (another account: 404), with byte ranges", async () => {
    const f = fakeStore();
    const { id } = await uploaded(f);
    const full = await playRecording(db, me, slug, id, null, f.store);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("audio/mpeg");
    expect(full.headers.get("cache-control")).toContain("private");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const part = await playRecording(db, me, slug, id, "bytes=2-4", f.store);
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/8");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(new Uint8Array([3, 4, 5]));
    // Another account's member, through their own account or this one, and nobody signed in: 404.
    expect((await playRecording(db, other, slug, id, null, f.store)).status).toBe(404);
    expect((await playRecording(db, other, otherSlug, id, null, f.store)).status).toBe(404);
    expect((await playRecording(db, null, slug, id, null, f.store)).status).toBe(404);
    expect((await playRecording(db, me, slug, "not-a-uuid", null, f.store)).status).toBe(404);
    await deleteSource(db, acc, id, { store: f.fileStore });
  });

  it("delete removes the kept recording from the store", async () => {
    const f = fakeStore();
    const { id, pathname } = await uploaded(f);
    expect(f.files.has(pathname)).toBe(true);
    expect(await deleteSource(db, acc, id, { store: f.fileStore })).toBe(true);
    expect(f.files.has(pathname)).toBe(false);
    expect(f.calls).toContain(`del ${pathname}`);
    expect(await db.select().from(sources).where(eq(sources.id, id))).toHaveLength(0);
  });
});
