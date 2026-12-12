/**
 * Agent trace WP1 (lib/trace) on PGlite, ScriptedLlm only (no model is ever called): one turn_records row per agent
 * message (reply, fixed, failed, opener), deduplicated trace_texts, reads scoped by account, cascades, the keep period
 * (expiry and manual deletion), a recorder that throws, the call helper against the store, and the byte-identity guard:
 * the same scripted conversation with the recorder on and with a no-op recorder sends the model the same requests and
 * stores the same messages and tool calls.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { conversations, leads, messages, sellerAccounts, toolCalls, traceTexts, turnRecords, users } from "@/db/schema";
import { addFact } from "@/lib/agent/service";
import { ScriptedLlm, type LlmRequest } from "@/lib/agent/llm";
import { runBuyerTurn } from "@/lib/agent/turn";
import { startTestLabChat } from "@/lib/chat/start";
import { newCallTrace } from "@/lib/trace/call";
import { traceVersionOf } from "@/lib/trace/record";
import { deleteTraceHeavy, expireTraceHeavy, saveTraceKeepDays } from "@/lib/trace/retention";
import { traceTextOf, turnHeavyOf, turnRecordsOf, writeTurnRecord, type TraceRecorder } from "@/lib/trace/store";
import { agentVersions } from "@/db/schema";
import { historyToolUseId, replayedResult } from "@/lib/agent/history";
import { salesSettingsOf } from "@/lib/agent/sales-settings";
import { v2ResultForModel } from "@/lib/agent/v2/tools";
import { createTestDb, type TestDb } from "../helpers/db";
import { deal, normalizedRequest, say, seedLeanAccount, use, type Round } from "../helpers/agent-lean";

type Turn = { buyer: string; rounds: Round[] };

/** Tool rounds, a knowledge lookup, an objection and a figure rewrite. */
const SCRIPT = (): Turn[] => [
  {
    buyer: "Do the sensors have a warranty?",
    rounds: [
      () => ({ content: [use("tr-1a", "lookup_knowledge", { query: "sensor warranty" })] }),
      () => ({ content: [say("Yes, the sensors come with a 24-month warranty. What kind of business is it for?")] }),
    ],
  },
  {
    buyer: "A restaurant. Honestly it sounds too expensive for us.",
    rounds: [
      () => ({ content: [use("tr-2a", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Restaurant", provenance: "buyer" }], objection: { play: "too_expensive", buyer_words: "too expensive for us", step: 1, attempt: false, status: "open" } }))] }),
      () => ({ content: [say("I understand. Is it more than you planned to spend, or more than another offer you have?")] }),
    ],
  },
  {
    buyer: "More than planned. What does the whole kit cost?",
    rounds: [
      () => ({ content: [say("The whole kit costs ₪12,345 for your restaurant.")] }),
      () => ({ content: [say("The price depends on how many sites you have. How many sites is it for?")] }),
    ],
  },
];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Rows as plain JSON without what changes from run to run (ids, timestamps). */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v).replace(UUID, "<id>").replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<t>").replace(/toolu_h_[A-Za-z0-9_-]+/g, "<tu>"));

type Run = { accountId: string; conversationId: string; leadId: string; requests: LlmRequest[]; results: string[] };

async function seeded(db: TestDb, name: string) {
  const [{ id: admin }] = await db.insert(users).values({ clerkId: `tr-${name}`, email: `tr-${name}@x.test`, firstName: "T", role: "super_admin" }).returning();
  const accountId = await seedLeanAccount(db, admin, "Tracelab");
  await addFact(db, { userId: admin, actingAs: false }, accountId, { topic: "Warranty", statement: "Installation is included in the first year.", sourceLabel: "Terms", sourceLocator: "p.5" });
  return { admin, accountId };
}

async function runScript(db: TestDb, accountId: string, admin: string, recorder?: TraceRecorder): Promise<Run> {
  const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
  const run: Run = { accountId, conversationId: c.conversationId, leadId: c.leadId, requests: [], results: [] };
  for (const turn of SCRIPT()) {
    const llm = new ScriptedLlm(turn.rounds);
    const r = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: turn.buyer, trigger: "test lab", ...(recorder ? { traceRecorder: recorder } : {}) });
    run.requests.push(...llm.requests);
    run.results.push(r.status);
  }
  return run;
}

const stored = async (db: TestDb, conversationId: string) => ({
  messages: await db.select({ actor: messages.actor, body: messages.body, language: messages.language, usage: messages.usage }).from(messages)
    .where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.createdAt)),
  calls: await db.select({ sequence: toolCalls.sequence, name: toolCalls.name, input: toolCalls.input, result: toolCalls.result, outcome: toolCalls.outcome, rule: toolCalls.rule }).from(toolCalls)
    .where(eq(toolCalls.conversationId, conversationId)).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence)),
});

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let t2: Awaited<ReturnType<typeof createTestDb>>;
let admin: string;
let accountId: string;
let otherAccount: string;
let on: Run;
let off: Run;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  ({ admin, accountId } = await seeded(db, "a"));
  on = await runScript(db, accountId, admin);
  ({ accountId: otherAccount } = await seeded(db, "b"));
  // The same conversation on a fresh database with a no-op recorder.
  t2 = await createTestDb();
  const s2 = await seeded(t2.db, "a");
  off = await runScript(t2.db, s2.accountId, s2.admin, async () => {});
});
afterAll(async () => {
  await t.close();
  await t2.close();
});

describe("byte identity: recording changes nothing the model reads", () => {
  it("the recorder on and a no-op recorder send the same requests and store the same rows", async () => {
    expect(on.results).toEqual(["replied", "replied", "replied"]);
    expect(off.results).toEqual(on.results);
    // The figure rewrite ran (a fourth model round in turn 3) and the knowledge lookup and objection are in the requests.
    expect(on.requests).toHaveLength(6);
    expect(on.requests.map(normalizedRequest)).toEqual(off.requests.map(normalizedRequest));
    // Deep-equal apart from run-to-run ids and clock texts: system[0], system[1], tools, history and every tool result.
    for (let i = 0; i < on.requests.length; i++) {
      expect(on.requests[i].system[0]).toBe(off.requests[i].system[0]);
      expect(JSON.stringify(on.requests[i].tools)).toBe(JSON.stringify(off.requests[i].tools));
    }
    expect(plain(await stored(db, on.conversationId))).toEqual(plain(await stored(t2.db, off.conversationId)));
    // The tool result the model read carries no source id or locator.
    expect(JSON.stringify(on.requests[1].messages)).not.toContain("p.5");
    // The no-op recorder wrote no turn record (the opener's record is the opener site's own write).
    expect((await t2.db.select({ kind: turnRecords.kind }).from(turnRecords)).map((r) => r.kind)).toEqual(["opener"]);
  });
});

describe("byte identity: the requests carry nothing of the trace", () => {
  it("no request's system, tools or messages hold a trace-only key or value", () => {
    for (const req of on.requests) {
      const json = JSON.stringify({ system: req.system, tools: req.tools, messages: req.messages });
      // factHits / sourceId / locator: the memo's side channel and the record's knowledge; "p.5": the fixture fact's locator.
      for (const k of ["factHits", "sourceId", "locator", "Locator", "p.5", "turn_record", "heavyKeepDays", "playbookHash", "stableHash"]) expect(json, k).not.toContain(k);
    }
  });

  it("every tool result the model read is the projection of the persisted tool_calls.result (history replay), plus the live extras", async () => {
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, on.conversationId));
    const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
    const sales = salesSettingsOf(version.playbook);
    const rows = await db.select().from(toolCalls).where(eq(toolCalls.conversationId, on.conversationId)).orderBy(asc(toolCalls.createdAt), asc(toolCalls.sequence));
    const projection = (r: (typeof rows)[number]) => v2ResultForModel(r.name, replayedResult({ name: r.name, result: r.result }), {}, sales);
    const byHistoryId = new Map(rows.map((r) => [historyToolUseId(r.id), r] as const));
    // The live tool uses of the script, in order, are the stored rows the model called (reply_figures is the app's own).
    const called = rows.filter((r) => r.name !== "reply_figures");
    const liveIds: string[] = [];
    let replayed = 0;
    for (const req of on.requests) {
      for (const m of req.messages) {
        if (m.role !== "user" || !Array.isArray(m.content)) continue;
        for (const b of m.content as { type: string; tool_use_id?: string; content?: unknown }[]) {
          if (b.type !== "tool_result") continue;
          expect(typeof b.content).toBe("string");
          const content = b.content as string;
          const fromHistory = byHistoryId.get(b.tool_use_id!);
          if (fromHistory) {
            replayed++;
            expect(content).toBe(JSON.stringify(projection(fromHistory)));
            continue;
          }
          if (!liveIds.includes(b.tool_use_id!)) liveIds.push(b.tool_use_id!);
          const row = called[liveIds.indexOf(b.tool_use_id!)];
          // Live (this turn): the same projection plus what the turn adds to the view (the stage block, the card).
          const live = JSON.parse(content) as Record<string, unknown>;
          const { stage: _s, objection_card: card, next: _n, ...rest } = live;
          void _s;
          void _n;
          const { objection_note: _note, ...base } = projection(row);
          void _note;
          expect(rest).toEqual(card ? base : projection(row));
        }
      }
    }
    expect(liveIds).toEqual(["tr-1a", "tr-2a"]);
    expect(replayed).toBeGreaterThan(0);
  });
});

describe("chat writes", () => {
  it("one row per agent message: the opener, then one reply per turn, with step, hashes and parts", async () => {
    const agent = await db.select().from(messages).where(and(eq(messages.conversationId, on.conversationId), eq(messages.actor, "agent"))).orderBy(asc(messages.createdAt));
    const rows = await turnRecordsOf(db, accountId, on.conversationId);
    expect(rows.map((r) => r.messageId)).toEqual(agent.map((m) => m.id));
    expect(rows.map((r) => r.record.kind)).toEqual(["opener", "reply", "reply", "reply"]);
    const [opener, r1, r2, r3] = rows.map((r) => r.record);
    expect(opener.parts.opening).toMatchObject({ source: "general_question", language: "en" });
    for (const r of [r1, r2, r3]) {
      expect(r.governed).toMatchObject({ promptCode: "chat-v2", build: "dev", versionStatus: "draft", playbookHash: opener.governed.playbookHash });
      expect(r.governed.stableHash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.governed.toolsHash).toMatch(/^[0-9a-f]{64}$/);
      expect(r.channel).toBe("chat");
      expect(r.step?.id).toBeTruthy();
      expect(r.model.tokens).toMatchObject({ in: expect.any(Number) });
    }
    // The stable prompt and tools are the same every turn; the per-turn context is not.
    expect(new Set([r1, r2, r3].map((r) => r.governed.stableHash)).size).toBe(1);
    expect(r2.governed.contextHash).not.toBe(r3.governed.contextHash);
    // Hashes are those of what the model actually read.
    const { sha256 } = await import("@/lib/trace/hash");
    expect(r1.governed.stableHash).toBe(sha256(on.requests[0].system[0]));
    expect(r1.governed.contextHash).toBe(sha256(on.requests[0].system[1]));
    // Turn 1: the knowledge lookup with the fact's source from the memo.
    expect(r1.knowledge).toEqual([{ query: "sensor warranty", facts: expect.arrayContaining([expect.objectContaining({ locator: "p.5", label: "Terms" })]) }]);
    expect(r1.model.rounds).toBe(2);
    // Turn 2: the objection the agent saved and the card it was given.
    expect(r2.objection).toMatchObject({ play: "too_expensive", step: 1, attempt: false, status: "open", repeatSave: false });
    expect(r2.parts.cards).toEqual([expect.objectContaining({ play: "too_expensive", own: false, stepsTaken: [1] })]);
    expect(r2.parts.cards[0].stepsOffered.length).toBeGreaterThan(0);
    expect(r2.parts.openObjection).toBeNull();
    // Turn 3: the objection is open at turn start (step paused), and the figure check rewrote the reply.
    expect(r3.parts.openObjection).toMatchObject({ play: "too_expensive", stepsTaken: [1] });
    expect(r3.step?.paused).toBe(true);
    expect(r3.guards).toEqual([expect.objectContaining({ kind: "figures_rewrite", rule: "Figures not from a tool", detail: "12,345" })]);
    expect(r3.model.rounds).toBe(2);
    // The step column matches the record.
    const [col] = await db.select({ stepId: turnRecords.stepId, play: turnRecords.objectionPlay }).from(turnRecords).where(eq(turnRecords.messageId, rows[2].messageId));
    expect(col).toEqual({ stepId: r2.step!.id, play: "too_expensive" });
  });

  it("heavy holds what the model read (as the test lab's view), with the account's keep period stamped", async () => {
    const rows = await turnRecordsOf(db, accountId, on.conversationId);
    expect(rows.map((r) => [r.heavyHeld, r.heavyKeepDays])).toEqual([[false, 90], [true, 90], [true, 90], [true, 90]]);
    const heavy = (await turnHeavyOf(db, accountId, rows[2].messageId))!;
    expect(heavy.context).toBe(on.requests[2].system[1]);
    expect(heavy.results).toEqual([expect.objectContaining({ sequence: 1, name: "update_deal_state", view: expect.objectContaining({ objection_card: expect.anything() }) })]);
    // The figure note the model read on the rewrite is the reply_figures view.
    const h3 = (await turnHeavyOf(db, accountId, rows[3].messageId))!;
    expect(h3.results).toEqual([expect.objectContaining({ name: "reply_figures", view: expect.anything() })]);
    // Sizes: a record stays small (about 0.6-1.5 KB of JSON); heavy is a few KB.
    for (const r of rows) expect(JSON.stringify(r.record).length).toBeLessThan(4000);
    expect(JSON.stringify(heavy).length).toBeLessThan(20_000);
  });

  it("trace_texts: one playbook and one stable text for the whole conversation", async () => {
    const texts = await db.select({ kind: traceTexts.kind, hash: traceTexts.hash, bytes: traceTexts.bytes }).from(traceTexts).where(eq(traceTexts.accountId, accountId));
    expect(texts.map((x) => x.kind).sort()).toEqual(["instructions", "playbook"]);
    const rows = await turnRecordsOf(db, accountId, on.conversationId);
    const stableText = await traceTextOf(db, accountId, rows[1].record.governed.stableHash);
    expect(stableText).toEqual({ kind: "instructions", body: on.requests[0].system[0] });
    const pb = await traceTextOf(db, accountId, rows[1].record.governed.playbookHash);
    expect(JSON.parse(pb!.body)).toMatchObject({ model: expect.any(String), playbook: expect.objectContaining({ agentName: expect.any(String) }) });
  });

  it("another account reads nothing", async () => {
    const rows = await turnRecordsOf(db, accountId, on.conversationId);
    expect(await turnRecordsOf(db, otherAccount, on.conversationId)).toEqual([]);
    expect(await turnHeavyOf(db, otherAccount, rows[1].messageId)).toBeNull();
    expect(await traceTextOf(db, otherAccount, rows[1].record.governed.stableHash)).toBeNull();
    expect(await deleteTraceHeavy(db, otherAccount, on.conversationId)).toBe(0);
  });

  it("fixed replies: the card-number line and the opt-out", async () => {
    const card = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const r = await runBuyerTurn(db, new ScriptedLlm([]), { accountId, conversationId: card.conversationId, text: "my card is 4111 1111 1111 1111", trigger: "test lab" });
    expect(r.status).toBe("replied");
    const [fixed] = (await turnRecordsOf(db, accountId, card.conversationId)).filter((x) => x.record.kind === "fixed");
    expect(fixed.messageId).toBe(r.status === "replied" ? r.messageId : "");
    expect(fixed.record).toMatchObject({ kind: "fixed", governed: { promptCode: "fixed", stableHash: "", toolsHash: "" }, guards: [{ kind: "fixed_reply", code: "card_number" }], step: null, model: { rounds: 0, tokens: null } });
    expect(fixed.heavyHeld).toBe(false);

    const stop = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const s = await runBuyerTurn(db, new ScriptedLlm([]), { accountId, conversationId: stop.conversationId, text: "STOP", trigger: "test lab" });
    expect(s.status).toBe("replied");
    const kinds = (await turnRecordsOf(db, accountId, stop.conversationId)).map((x) => [x.record.kind, x.record.guards]);
    expect(kinds).toEqual([["opener", []], ["fixed", [{ kind: "fixed_reply", code: "opt_out" }]]]);
  });

  it("failed: the system line of a turn whose model call failed, with the tools that ran", async () => {
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const r = await runBuyerTurn(db, new ScriptedLlm([() => ({ content: [use("f-1", "search_catalog", { query: "sensor" })] })]), { accountId, conversationId: c.conversationId, text: "Hi, sensors?", trigger: "test lab" });
    expect(r.status).toBe("error");
    const [sys] = await db.select().from(messages).where(and(eq(messages.conversationId, c.conversationId), eq(messages.actor, "system")));
    const rows = await turnRecordsOf(db, accountId, c.conversationId);
    const failed = rows.find((x) => x.messageId === sys.id)!;
    expect(failed.record).toMatchObject({ kind: "failed", error: "Error", governed: { promptCode: "chat-v2" }, model: { rounds: 1 } });
    expect((await turnHeavyOf(db, accountId, sys.id))!.results).toEqual([expect.objectContaining({ sequence: 1, name: "search_catalog" })]);
  });

  it("a recorder that throws leaves the reply sent and the turn's other writes intact", async () => {
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const llm = new ScriptedLlm([
      () => ({ content: [use("x-1", "update_deal_state", deal(true, { updates: [{ key: "business_type", value: "Bakery", provenance: "buyer" }] }))] }),
      () => ({ content: [say("A bakery, great. How many sites?")] }),
    ]);
    const r = await runBuyerTurn(db, llm, { accountId, conversationId: c.conversationId, text: "We are a bakery.", trigger: "test lab", traceRecorder: async () => { throw new Error("db down"); } });
    expect(r).toMatchObject({ status: "replied", text: "A bakery, great. How many sites?", calls: 1 });
    const id = r.status === "replied" ? r.messageId : "";
    expect(await db.select().from(messages).where(eq(messages.id, id))).toHaveLength(1);
    expect(await db.select().from(toolCalls).where(eq(toolCalls.messageId, id))).toHaveLength(1);
    expect(await db.select().from(turnRecords).where(eq(turnRecords.messageId, id))).toHaveLength(0);
    // The V2 bookkeeping after the reply still ran (the test lab's hidden view).
    const { v2ViewsOf } = await import("@/lib/agent/v2/trace");
    expect((await v2ViewsOf(db, accountId, { id: c.conversationId, leadId: c.leadId })).has(id)).toBe(true);
  });
});

describe("retention", () => {
  it("the company setting is stamped on new rows only; invalid values are refused", async () => {
    const actor = { userId: admin, actingAs: false };
    expect(await saveTraceKeepDays(db, actor, accountId, 45)).toBe("invalid");
    for (const v of ["", " ", [], "0.0", null]) expect(await saveTraceKeepDays(db, actor, accountId, v)).toBe("invalid");
    expect(await saveTraceKeepDays(db, actor, accountId, "30")).toBe("saved");
    expect(await saveTraceKeepDays(db, actor, accountId, 30)).toBe("unchanged");
    expect((await db.select({ d: sellerAccounts.traceKeepDays }).from(sellerAccounts).where(eq(sellerAccounts.id, accountId)))[0].d).toBe(30);
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    await runBuyerTurn(db, new ScriptedLlm([() => ({ content: [say("Hello! What kind of business is it for?")] })]), { accountId, conversationId: c.conversationId, text: "Hello", trigger: "test lab" });
    expect((await turnRecordsOf(db, accountId, c.conversationId)).map((r) => r.heavyKeepDays)).toEqual([30, 30]);
    // The earlier conversation keeps the period it was written with.
    expect((await turnRecordsOf(db, accountId, on.conversationId)).map((r) => r.heavyKeepDays)).toEqual([90, 90, 90, 90]);
    expect(await saveTraceKeepDays(db, actor, accountId, 0)).toBe("saved");
  });

  it("expireTraceHeavy nulls only heavy, only once the stamped period has passed, never with 0", async () => {
    const rows = (await turnRecordsOf(db, accountId, on.conversationId)).filter((r) => r.heavyHeld);
    const [a, b, c] = rows.map((r) => r.messageId);
    const day = 86_400_000;
    const now = new Date();
    const set = (id: string, keep: number | null, ageDays: number) =>
      db.update(turnRecords).set({ heavyKeepDays: keep, createdAt: new Date(now.getTime() - ageDays * day) }).where(eq(turnRecords.messageId, id));
    await set(a, 30, 31); // due
    await set(b, 0, 4000); // never
    await set(c, null, 89); // the default (90): not yet
    expect(await expireTraceHeavy(db, now)).toBe(1);
    const after = await db.select({ id: turnRecords.messageId, heavy: turnRecords.heavy, record: turnRecords.record, keep: turnRecords.heavyKeepDays }).from(turnRecords).where(eq(turnRecords.conversationId, on.conversationId));
    const byId = new Map(after.map((r) => [r.id, r]));
    expect(byId.get(a)!.heavy).toBeNull();
    expect(byId.get(a)!.record.kind).toBe("reply");
    expect(byId.get(a)!.keep).toBe(30);
    expect(byId.get(b)!.heavy).not.toBeNull();
    expect(byId.get(c)!.heavy).not.toBeNull();
    // A day later the default period has passed too; 0 still never expires.
    expect(await expireTraceHeavy(db, new Date(now.getTime() + 2 * day))).toBe(1);
    expect((await turnHeavyOf(db, accountId, c))).toBeNull();
    expect((await turnHeavyOf(db, accountId, b))).not.toBeNull();
  });

  it("deleteTraceHeavy removes what the model read for one of this account's conversations; the records stay", async () => {
    expect(await deleteTraceHeavy(db, accountId, on.conversationId)).toBe(1);
    const rows = await turnRecordsOf(db, accountId, on.conversationId);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => !r.heavyHeld)).toBe(true);
    // The deleted one's period is cleared (as a deleted recording's); the expired ones keep theirs (the default one was null).
    expect(rows.map((r) => r.heavyKeepDays).sort()).toEqual([30, 90, null, null]);
  });
});

describe("call helper (lib/trace/call.ts) against the store", () => {
  it("one record per line: the instructions stored once, the opening on the first line, guards on the line they came before", async () => {
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
    const trace = newCallTrace(db, { accountId, conversationId: c.conversationId, sessionId: null, isTest: true, version: traceVersionOf(version), model: "gpt-realtime-x", traceKeepDays: 180 });
    trace.instructions("CALL INSTRUCTIONS v1", { promptCode: "voice-lean" });
    trace.opening({ continuing: false, expected: "What do you keep cold?", language: "en" });
    trace.guard("price_cut", 42);
    const line = async (body: string) => (await db.insert(messages).values({ accountId, conversationId: c.conversationId, actor: "agent", body, agentVersionId: version.id }).returning())[0].id;
    const m1 = await line("Hi, this is the assistant. What do you keep cold?");
    expect(await trace.rowSettled(m1, { step: null, tools: [{ name: "update_deal_state", input: {}, outcome: "refused", rule: "Invalid objection", result: { ok: false } }] })).toBe(true);
    const m2 = await line("Got it.");
    expect(await trace.rowSettled(m2)).toBe(true);
    const rows = (await turnRecordsOf(db, accountId, c.conversationId)).filter((r) => r.record.channel === "call");
    expect(rows.map((r) => r.messageId)).toEqual([m1, m2]);
    expect(rows[0].record).toMatchObject({
      kind: "reply", governed: { promptCode: "voice-lean", contextHash: null }, parts: { opening: { source: "welcome_prompt", expected: "What do you keep cold?", language: "en" } },
      guards: [{ kind: "tool_refused", tool: "update_deal_state", rule: "Invalid objection" }, { kind: "voice", code: "price_cut", detail: "42" }],
      model: { id: "gpt-realtime-x" },
    });
    expect(rows[1].record.parts.opening).toBeNull();
    expect(rows[1].record.guards).toEqual([]);
    expect(rows.map((r) => r.heavyKeepDays)).toEqual([180, 180]);
    const { sha256 } = await import("@/lib/trace/hash");
    expect(rows[0].record.governed.stableHash).toBe(sha256("CALL INSTRUCTIONS v1"));
    expect(await traceTextOf(db, accountId, sha256("CALL INSTRUCTIONS v1"))).toEqual({ kind: "instructions", body: "CALL INSTRUCTIONS v1" });
    // A failing writer: the line stays, row() says false.
    const failing = newCallTrace(db, { accountId, conversationId: c.conversationId, sessionId: null, isTest: true, version: traceVersionOf(version), model: "gpt-realtime-x", recorder: async () => { throw new Error("x"); } });
    expect(await failing.rowSettled(await line("Third."))).toBe(false);
    // A continuing call.
    const cont = newCallTrace(db, { accountId, conversationId: c.conversationId, sessionId: null, isTest: true, version: traceVersionOf(version), model: "gpt-realtime-x", recorder: writeTurnRecord });
    cont.opening({ continuing: true, language: "en" });
    const m4 = await line("Picking up where we left off.");
    await cont.rowSettled(m4);
    expect((await turnRecordsOf(db, accountId, c.conversationId)).find((r) => r.messageId === m4)!.record.parts.opening).toEqual({ source: "continuing", language: "en" });
  });
});

describe("call helper: late tools (addTools) against the store", () => {
  it("merges the late tools into the stored line; the objection column follows; another account's message is never touched", async () => {
    const c = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, c.conversationId));
    const [version] = await db.select().from(agentVersions).where(eq(agentVersions.id, conv.agentVersionId));
    const trace = newCallTrace(db, { accountId, conversationId: c.conversationId, sessionId: null, isTest: true, version: traceVersionOf(version), model: "gpt-realtime-x", waitUntil: null });
    trace.guard("price_cut", 3);
    const [m] = await db.insert(messages).values({ accountId, conversationId: c.conversationId, actor: "agent", body: "Sure.", agentVersionId: version.id }).returning();
    expect(await trace.rowSettled(m.id)).toBe(true);
    expect(await trace.addToolsSettled(m.id, [
      { name: "update_deal_state", input: { objection: { play: "too_expensive", step: 1, attempt: false, status: "open" } }, outcome: "ok", result: { objection_recorded: { play: "too_expensive", status: "open", steps_used: [], attempts: 0 } } },
      { name: "create_quote", input: {}, outcome: "refused", rule: "Missing details", result: { ok: false } },
    ])).toBe(true);
    const [row] = await db.select().from(turnRecords).where(eq(turnRecords.messageId, m.id));
    expect(row.objectionPlay).toBe("too_expensive");
    expect(row.record.guards).toEqual([{ kind: "voice", code: "price_cut", detail: "3" }, { kind: "tool_refused", tool: "create_quote", rule: "Missing details" }]);
    expect(row.record.objection).toMatchObject({ play: "too_expensive", step: 1 });
    // The same message id under another account: no record there, nothing written.
    const other = newCallTrace(db, { accountId: otherAccount, conversationId: c.conversationId, sessionId: null, isTest: true, version: traceVersionOf(version), model: "gpt-realtime-x", waitUntil: null });
    const warn = (await import("vitest")).vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await other.addToolsSettled(m.id, [{ name: "create_quote", input: {}, outcome: "refused", rule: "x", result: {} }])).toBe(false);
    warn.mockRestore();
    const [again] = await db.select().from(turnRecords).where(eq(turnRecords.messageId, m.id));
    expect(again.record.guards).toHaveLength(2);
  });
});

describe("cascade", () => {
  it("records go with their conversation and lead; texts with the account", async () => {
    const c1 = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    const c2 = (await startTestLabChat(db, accountId, admin, { language: "en" }))!;
    expect(await turnRecordsOf(db, accountId, c1.conversationId)).toHaveLength(1);
    await db.delete(conversations).where(eq(conversations.id, c1.conversationId));
    expect(await db.select().from(turnRecords).where(eq(turnRecords.conversationId, c1.conversationId))).toHaveLength(0);
    await db.delete(leads).where(eq(leads.id, c2.leadId));
    expect(await db.select().from(turnRecords).where(eq(turnRecords.conversationId, c2.conversationId))).toHaveLength(0);
    expect((await db.select().from(traceTexts).where(eq(traceTexts.accountId, otherAccount))).length).toBe(0);
    await db.delete(sellerAccounts).where(eq(sellerAccounts.id, accountId));
    expect(await db.select().from(turnRecords).where(eq(turnRecords.accountId, accountId))).toHaveLength(0);
    expect(await db.select().from(traceTexts).where(eq(traceTexts.accountId, accountId))).toHaveLength(0);
  });
});
