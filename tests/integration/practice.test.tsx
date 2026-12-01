/**
 * Simulation room (lib/practice) on PGlite with the scripted model (ScriptedLlm): a whole chat session (start, a
 * version 2 recipe,
 * turns, end, scorecard), what is stored and counted, the refusals, account isolation, the seller agent kept off
 * practice conversations, the page and actions behind the company's switch (each person their own sessions, a super
 * admin all), and the switch in Settings. No real API is called:
 * the actions' model comes from lib/practice/model.ts, replaced here by the scripted one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { conversations, leads, messages, practiceSessions, sellerAccounts, users, type SellerAccount, type User } from "@/db/schema";
import { CHARACTERS } from "@/lib/practice/characters";
import { isRecipe, type PracticePersona } from "@/lib/practice/types";
import type { Block, LlmClient, LlmRequest } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { scorecardInput, scorecardInputV2 } from "../helpers/practice";
import { asVersion1 } from "../helpers/practice-v1";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, llm: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => {
    // A non-member: requireAccount's own 404.
    if (holder.access instanceof Error) throw holder.access;
    return holder.access;
  },
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@/lib/practice/model", () => ({ practiceModel: () => holder.llm }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
// The account layout (the menu) loads the fonts: stand-ins.
vi.mock("next/font/google", () => ({ JetBrains_Mono: () => ({ variable: "", className: "" }), Noto_Sans_Hebrew: () => ({ variable: "", className: "" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "app.example.com" }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { ScriptedLlm } = await import("@/lib/agent/llm");
const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, listTestConversations, startTestConversation } = await import("@/lib/agent/service");
const { runBuyerTurn } = await import("@/lib/agent/turn");
const { listInbox, inboxConversation } = await import("@/lib/conversations/inbox");
const { loadGoLiveInput } = await import("@/lib/accounts/go-live");
const { writtenOpenerText } = await import("@/lib/chat/start");
const { createVoiceSession } = await import("@/lib/voice/service");
const { aiUsageThisMonth } = await import("@/lib/ai/usage");
const { listPracticeSessions, loadPracticeSession, startPracticeSession } = await import("@/lib/practice/service");
const { runPracticeTurn } = await import("@/lib/practice/buyer");
const { scorePracticeSession } = await import("@/lib/practice/judge");
const actions = await import("@/app/app/[account]/practice/actions");
const { default: PracticePage } = await import("@/app/app/[account]/practice/page");
const { savePracticeRoomAction } = await import("@/app/app/[account]/settings/practice-actions");
const { default: AccountLayout } = await import("@/app/app/[account]/layout");
const { auditLog } = await import("@/db/schema");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let account: SellerAccount;
let other: SellerAccount;

const say = (text: string): Block => ({ type: "text", text });
const BUYER_USAGE = { inputTokens: 1200, outputTokens: 40, cacheReadTokens: 800, cacheWriteTokens: 300 };
/** A scripted buyer reply with its usage, on the role's model. */
const buyer = (text: string) => () => ({ content: [say(text)], usage: BUYER_USAGE, model: "claude-sonnet-5-5" });
/** A scripted judge reply: the scorecard tool call. */
const judge = (input: unknown) => () => ({
  content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input }] as Block[],
  usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5",
});
/** A model that must not be called. */
const never: LlmClient = { create: async () => { throw new Error("the model must not be called"); } };

const mkAccount = async (name: string) => {
  const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "1000", ownerName: "O", ownerEmail: `${name}@x.test` });
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  const id = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  await ensureDraftVersion(db, id);
  return (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id)))[0];
};

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "pa", email: "admin@p.test", firstName: "Ada", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "ps", email: "seller@p.test", firstName: "Sol", role: "user" }).returning();
  account = await mkAccount("Practiceco");
  other = await mkAccount("Otherco");
});
afterAll(async () => tdb.close());
beforeEach(() => { holder.llm = null; });

const as = (user: User, acc: SellerAccount = account) => {
  holder.access = { account: acc, user, actingAs: user.role === "super_admin", role: user.role === "super_admin" ? "platform_admin" : "seller_admin" };
};
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ slug: account.slug, ...fields })) f.set(k, v);
  return f;
};
const redirected = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const url = (e as { url?: string }).url;
    if (url) return url;
    throw e;
  }
  throw new Error("no redirect");
};
type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const render = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp) }));

/** The gender sign after a name (GENDER_MARK_PLACEMENT "name"), as a RegExp source. */
const sign = (id: string, gender: "woman" | "man") => `<svg [^>]*role="img" aria-label="a ${gender}" class="sas-psign sas-buyer--${id} sas-psign--name" data-gender-mark="${gender}"><path d="[^"]+"></path></svg>`;
describe("a whole chat session with the scripted model", () => {
  it("start, two turns, end and scorecard: actors, usage, status and the rollup", async () => {
    const before = (await aiUsageThisMonth(db, account.id)).byModel.find((m) => m.model === "claude-sonnet-5-5")?.calls ?? 0;
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en", choice: { character: "daniel", objections: { mode: "pick", keys: ["play:too_expensive"] } } });
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    // New sessions are version 2 recipes; persona_id holds the character.
    expect(row).toMatchObject({ accountId: account.id, userId: admin.id, personaId: "daniel", mode: "chat", language: "en", status: "open" });
    expect(row.persona).toMatchObject({ v: 2, character: { id: "daniel" }, objections: { mode: "focus" }, hidden: { character: false, objections: false } });
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, s.conversationId));
    expect(conv).toMatchObject({ channel: "practice", isTest: true, agentVersionId: s.version.id });
    const [lead] = await db.select().from(leads).where(eq(leads.id, conv.leadId));
    expect(lead).toMatchObject({ isTest: true, sourceLabel: "Simulation room", fullName: "Practice buyer · Daniel" });

    const oneConcern = [{ concern: 1, score: 4, found_behind: "yes", evidence: "", advice: "Keep asking why." }];
    const llm = new ScriptedLlm([buyer("Hi. What is it about?"), buyer("It sounds expensive."), judge(scorecardInputV2({ questions_covered: [], objections: oneConcern }, { closing: 2 }))]);
    expect(await runPracticeTurn(db, llm, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hello, this is Ada from Practiceco." })).toMatchObject({ status: "replied", text: "Hi. What is it about?" });
    expect(await runPracticeTurn(db, llm, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "You asked about a plan. How many people?" })).toMatchObject({ status: "replied" });
    // The buyer request: the persona's stable prompt, no tools, the person's lines as user turns.
    const req = llm.requests[1] as LlmRequest;
    expect(req).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", tools: [] });
    expect(req.system[0]).toContain("You are playing a buyer in a sales practice conversation");
    expect(req.system[0]).toContain("Your name is Daniel.");
    expect(req.system[0]).toContain("- You say the price is too high. What is really behind it: ");
    expect(req.system[0]).toContain("You raise this at a natural moment: once a price or a recommendation has been mentioned.");
    expect(req.system[1]).toBe("");
    expect(req.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);

    const lines = await db.select().from(messages).where(eq(messages.conversationId, s.conversationId)).orderBy(messages.createdAt);
    expect(lines.map((l) => [l.actor, l.actorUserId === admin.id])).toEqual([["human", true], ["buyer", false], ["human", true], ["buyer", false]]);
    expect(lines[1].usage).toEqual({ ...BUYER_USAGE, model: "claude-sonnet-5-5" });
    expect(lines[0].usage).toBeNull();

    const r = await scorePracticeSession(db, llm, { accountId: account.id, sessionId: s.sessionId });
    expect(r.status).toBe("scored");
    const judgeReq = llm.requests[2] as LlmRequest;
    expect(judgeReq.tools.map((t) => t.name)).toEqual(["submit_scorecard"]);
    expect(String(judgeReq.messages[0].content)).toContain("[S2] Salesperson: You asked about a plan.");
    // The version 2 judge: its instructions, tool and the recipe sheet.
    expect(judgeReq.system[0]).toContain("Judge how the salesperson adapted to this buyer's manner");
    expect(JSON.stringify(judgeReq.tools[0].input_schema)).toContain("found_behind");
    expect(String(judgeReq.messages[0].content)).toContain("<buyer_sheet>\nBuyer: Daniel, a man (easy).");
    const [scored] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(scored.status).toBe("scored");
    expect(scored.endedAt).not.toBeNull();
    expect(scored.scorecard).toMatchObject({ v: 2, outcome: "next_step", overall: 69, model: "claude-sonnet-5-5", objectionScore: 4, objections: [{ key: "play:too_expensive", score: 4, foundBehind: true }] });
    // The judge's usage is on a system line; the rollup counts both buyer replies and the judge.
    const system = (await db.select().from(messages).where(and(eq(messages.conversationId, s.conversationId), eq(messages.actor, "system"))));
    expect(system.map((m) => [m.body, m.usage?.inputTokens])).toEqual([["Scorecard written.", 3000]]);
    const after = (await aiUsageThisMonth(db, account.id)).byModel.find((m) => m.model === "claude-sonnet-5-5")!;
    expect(after.calls - before).toBe(3);
    // No more lines after the end; a second score is refused without a model call.
    expect((await runPracticeTurn(db, never, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "One more" })).status).toBe("not_open");
    expect((await scorePracticeSession(db, never, { accountId: account.id, sessionId: s.sessionId })).status).toBe("already_scored");
  });

  it("fewer than 2 messages from the person: no scorecard and no model call; the session stays open", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { language: "he" });
    if (!s.ok) throw new Error();
    expect((await scorePracticeSession(db, never, { accountId: account.id, sessionId: s.sessionId })).status).toBe("too_short");
    await runPracticeTurn(db, new ScriptedLlm([buyer("שלום")]), { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "שלום, כאן עדה" });
    expect((await scorePracticeSession(db, never, { accountId: account.id, sessionId: s.sessionId })).status).toBe("too_short");
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId)))[0].status).toBe("open");
  });

  it("a failed buyer reply keeps the person's line; the retry answers it. An invalid scorecard fails and can be retried", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok) throw new Error();
    const failing = new ScriptedLlm([() => { throw new Error("overloaded"); }]);
    expect((await runPracticeTurn(db, failing, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hi there" })).status).toBe("error");
    let lines = await db.select().from(messages).where(eq(messages.conversationId, s.conversationId)).orderBy(messages.createdAt);
    expect(lines.map((l) => l.actor)).toEqual(["human", "system"]);
    expect((await runPracticeTurn(db, new ScriptedLlm([buyer("Yes?")]), { accountId: account.id, conversationId: s.conversationId, userId: admin.id })).status).toBe("replied");
    // A retry with nothing unanswered does not call the model.
    expect((await runPracticeTurn(db, never, { accountId: account.id, conversationId: s.conversationId, userId: admin.id })).status).toBe("empty");
    await runPracticeTurn(db, new ScriptedLlm([buyer("Another supplier is cheaper.")]), { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "What matters most to you?" });
    lines = await db.select().from(messages).where(eq(messages.conversationId, s.conversationId)).orderBy(messages.createdAt);
    expect(lines.map((l) => l.actor)).toEqual(["human", "system", "buyer", "human", "buyer"]);

    // A moment pointing to a message that does not exist: invalid, so score_failed (usage kept on the system line).
    const bad = new ScriptedLlm([judge(scorecardInputV2({ moments: [{ message: 9, kind: "good", note: "x" }] }))]);
    expect((await scorePracticeSession(db, bad, { accountId: account.id, sessionId: s.sessionId })).status).toBe("failed");
    let [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(row.status).toBe("score_failed");
    const failedLine = (await db.select().from(messages).where(and(eq(messages.conversationId, s.conversationId), eq(messages.actor, "system")))).find((m) => m.body.includes("invalid scorecard"));
    expect(failedLine?.usage?.inputTokens).toBe(3000);
    // No tool call at all: failed too.
    expect((await scorePracticeSession(db, new ScriptedLlm([() => ({ content: [say("Here is my view")] })]), { accountId: account.id, sessionId: s.sessionId })).status).toBe("failed");
    expect((await scorePracticeSession(db, new ScriptedLlm([judge(scorecardInputV2())]), { accountId: account.id, sessionId: s.sessionId })).status).toBe("scored");
    [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(row.status).toBe("scored");
  });

  it("scoring is a claim: two at once make one model call and one usage row; a stale claim can be taken again, a fresh one cannot", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok) throw new Error();
    const talk = new ScriptedLlm([buyer("Hi."), buyer("Too expensive.")]);
    await runPracticeTurn(db, talk, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hello" });
    await runPracticeTurn(db, talk, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "What is your budget?" });
    // A judge that waits until the test lets it answer: both callers are in flight together.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow: LlmClient = {
      create: async (req) => {
        calls++;
        await gate;
        return new ScriptedLlm([judge(scorecardInputV2({ questions_covered: [] }))]).create(req);
      },
    };
    const first = scorePracticeSession(db, slow, { accountId: account.id, sessionId: s.sessionId });
    const second = scorePracticeSession(db, slow, { accountId: account.id, sessionId: s.sessionId });
    const loser = await Promise.race([first, second]);
    expect(loser.status).toBe("already_scoring");
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId)))[0].status).toBe("scoring");
    // The page shows the short scoring state, and the action sends a second click back to the session (no error).
    as(admin);
    const view = await render({ s: s.sessionId });
    expect(view).toContain("data-practice-scoring");
    expect(view).not.toContain('data-practice-score="retry"');
    holder.llm = never;
    expect(await redirected(actions.scorePracticeAction(form({ sessionId: s.sessionId })))).toBe(`/app/${account.slug}/practice?s=${s.sessionId}`);
    release();
    expect((await Promise.all([first, second])).map((r) => r.status).sort()).toEqual(["already_scoring", "scored"]);
    expect(calls).toBe(1);
    const usageRows = (await db.select().from(messages).where(and(eq(messages.conversationId, s.conversationId), eq(messages.actor, "system")))).filter((m) => m.usage);
    expect(usageRows).toHaveLength(1);
    // Scored is never scored again.
    expect((await scorePracticeSession(db, never, { accountId: account.id, sessionId: s.sessionId })).status).toBe("already_scored");

    // A claim left by a function that died: not taken again within 3 minutes, taken again after.
    const t = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!t.ok) throw new Error();
    const talk2 = new ScriptedLlm([buyer("Hi."), buyer("Ok.")]);
    await runPracticeTurn(db, talk2, { accountId: account.id, conversationId: t.conversationId, userId: admin.id, text: "Hello" });
    await runPracticeTurn(db, talk2, { accountId: account.id, conversationId: t.conversationId, userId: admin.id, text: "How many people?" });
    const claimedAt = new Date();
    await db.update(practiceSessions).set({ status: "scoring", endedAt: claimedAt }).where(eq(practiceSessions.id, t.sessionId));
    const at = (ms: number) => new Date(claimedAt.getTime() + ms);
    expect((await scorePracticeSession(db, never, { accountId: account.id, sessionId: t.sessionId, now: at(2 * 60_000) })).status).toBe("already_scoring");
    const retry = new ScriptedLlm([judge(scorecardInputV2({ questions_covered: [] }))]);
    expect((await scorePracticeSession(db, retry, { accountId: account.id, sessionId: t.sessionId, now: at(3 * 60_000 + 1) })).status).toBe("scored");
    expect(retry.requests).toHaveLength(1);
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, t.sessionId));
    expect(row.status).toBe("scored");
    expect(row.endedAt?.getTime()).toBe(at(3 * 60_000 + 1).getTime());
  });

  it("the spend cap stops turns and scorecards before any model call", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok) throw new Error();
    await db.update(sellerAccounts).set({ monthlySpendCapMinor: 0 }).where(eq(sellerAccounts.id, account.id));
    try {
      expect((await runPracticeTurn(db, never, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hi" })).status).toBe("spend_cap");
      expect(await db.select().from(messages).where(eq(messages.conversationId, s.conversationId))).toEqual([]);
    } finally {
      await db.update(sellerAccounts).set({ monthlySpendCapMinor: account.monthlySpendCapMinor }).where(eq(sellerAccounts.id, account.id));
    }
  });

  it("refuses languages the account does not sell in, another account's version and unknown modes; an unknown character is Autopilot", async () => {
    const auto = await startPracticeSession(db, account.id, admin.id, { language: "en", choice: { character: "nope" as never } });
    expect(auto.ok).toBe(true);
    expect(await startPracticeSession(db, account.id, admin.id, { language: "fr" })).toEqual({ ok: false, reason: "bad_language" });
    const theirs = await ensureDraftVersion(db, other.id);
    expect(await startPracticeSession(db, account.id, admin.id, { language: "en", versionId: theirs.id })).toEqual({ ok: false, reason: "no_version" });
    // Phase 2: voice is a mode (tests/integration/practice-voice.test.ts); anything else is refused.
    expect(await startPracticeSession(db, account.id, admin.id, { language: "en", mode: "video" as never })).toEqual({ ok: false, reason: "bad_mode" });
  });
});

describe("account isolation", () => {
  it("another account cannot read, list, write to or score a session", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok) throw new Error();
    expect(await loadPracticeSession(db, other.id, s.sessionId)).toBeNull();
    expect((await listPracticeSessions(db, other.id)).some((x) => x.id === s.sessionId)).toBe(false);
    expect((await listPracticeSessions(db, account.id)).some((x) => x.id === s.sessionId)).toBe(true);
    expect((await runPracticeTurn(db, never, { accountId: other.id, conversationId: s.conversationId, userId: admin.id, text: "Hi" })).status).toBe("not_found");
    expect((await scorePracticeSession(db, never, { accountId: other.id, sessionId: s.sessionId })).status).toBe("not_found");
    expect(await db.select().from(messages).where(eq(messages.conversationId, s.conversationId))).toEqual([]);
  });
});

describe("the seller agent stays off practice conversations", () => {
  it("not in the test lab's list, the inbox (any filter), go-live's test count; refused by runBuyerTurn and the opener", async () => {
    const lab = await startTestConversation(db, account.id, admin.id, { language: "en" });
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok || !lab) throw new Error();
    const listed = (await listTestConversations(db, account.id, 100)).map((c) => c.id);
    expect(listed).toContain(lab.conversationId);
    expect(listed).not.toContain(s.conversationId);
    for (const filter of ["all", "test", "needs_you", "agent", "human", "closed"] as const) {
      const inbox = await listInbox(db, account.id, { filter });
      expect(inbox.rows.some((r) => r.conversationId === s.conversationId), filter).toBe(false);
    }
    const testCount = (await listInbox(db, account.id, { filter: "test" })).counts.test;
    expect(testCount).toBe((await listTestConversations(db, account.id, 100)).length);
    expect(await inboxConversation(db, account.id, s.conversationId)).toBeNull();
    expect((await loadGoLiveInput(db, account)).testConversations).toBe(testCount);
    expect(await runBuyerTurn(db, never, { accountId: account.id, conversationId: s.conversationId, text: "Hi" })).toEqual({ status: "not_found" });
    expect(await db.select().from(messages).where(eq(messages.conversationId, s.conversationId))).toEqual([]);
    expect(await writtenOpenerText(db, account.id, s.conversationId, undefined, { versionId: s.version.id })).toBeNull();
    // Phase 2: a call on a practice conversation is allowed; the relay runs it with the practice profile (the AI buyer),
    // never the selling agent (tests/integration/practice-voice.test.ts).
    expect((await createVoiceSession(db, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, isTest: true }, { env: { VOICE_REALTIME: "scripted" } })).ok).toBe(true);
  });
});

describe("the page and actions: every member while the room is on", () => {
  /** The account with the room on or off (the row and the object requireAccount hands the page). */
  const room = async (on: boolean) => {
    await db.update(sellerAccounts).set({ practiceRoomOff: !on }).where(eq(sellerAccounts.id, account.id));
    account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
  };

  it("the room is on for a new account", async () => {
    expect(account.practiceRoomOff).toBe(false);
    expect(other.practiceRoomOff).toBe(false);
  });

  it("with the room off: 404 on the page and every action, for a member and for a super admin, nothing written", async () => {
    const s = await startPracticeSession(db, account.id, seller.id, { language: "en" });
    if (!s.ok) throw new Error();
    await room(false);
    try {
      const count = async () => (await db.select().from(practiceSessions).where(eq(practiceSessions.accountId, account.id))).length;
      const n = await count();
      holder.llm = never;
      for (const who of [seller, admin]) {
        as(who);
        await expect(render(), who.role).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(render({ s: s.sessionId })).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(actions.startPracticeAction(form({ persona: "ready", language: "en" }))).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(actions.sendPracticeMessageAction(form({ sessionId: s.sessionId, text: "Hi" }))).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(actions.scorePracticeAction(form({ sessionId: s.sessionId }))).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(actions.practiseAgainAction(form({ sessionId: s.sessionId }))).rejects.toThrow("NEXT_NOT_FOUND");
      }
      expect(await count()).toBe(n);
      expect(await db.select().from(messages).where(eq(messages.conversationId, s.conversationId))).toEqual([]);
    } finally {
      await room(true);
    }
  });

  it("a member cannot open, send to, score or redo another member's session; a super admin can open it", async () => {
    const theirs = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!theirs.ok) throw new Error();
    as(seller);
    holder.llm = never;
    const base = `/app/${account.slug}/practice`;
    const view = await render({ s: theirs.sessionId });
    expect(view).toContain('data-practice-view="start"');
    expect(view).not.toContain(`data-practice-row="${theirs.sessionId}"`);
    expect(await redirected(actions.sendPracticeMessageAction(form({ sessionId: theirs.sessionId, text: "Hi" })))).toBe(base);
    expect(await redirected(actions.scorePracticeAction(form({ sessionId: theirs.sessionId })))).toBe(base);
    expect(await redirected(actions.practiseAgainAction(form({ sessionId: theirs.sessionId })))).toBe(base);
    expect(await db.select().from(messages).where(eq(messages.conversationId, theirs.conversationId))).toEqual([]);
    // A super admin sees every session of the account (the list and the session).
    const mineS = await startPracticeSession(db, account.id, seller.id, { language: "en" });
    if (!mineS.ok) throw new Error();
    as(admin);
    expect(await render({ s: mineS.sessionId })).toContain('data-practice-view="session"');
    const list = await render({ tab: "sessions" });
    expect(list).toContain(`data-practice-row="${mineS.sessionId}"`);
    expect(list).toContain(`data-practice-row="${theirs.sessionId}"`);
    // The member's own list has only their own.
    as(seller);
    const own = await render({ tab: "sessions" });
    expect(own).toContain(`data-practice-row="${mineS.sessionId}"`);
    expect(own).not.toContain(`data-practice-row="${theirs.sessionId}"`);
  });

  it("Settings › Simulation room flips the switch, audits it and updates the menu; a non-member is refused", async () => {
    as(seller);
    const layout = async () => {
      type Layout = (p: { children: ReactElement; params: Promise<{ account: string }> }) => Promise<ReactElement>;
      return renderToStaticMarkup(await (AccountLayout as unknown as Layout)({ children: <main />, params: Promise.resolve({ account: account.slug }) }));
    };
    for (const who of [seller, admin]) {
      as(who);
      expect(await layout(), who.role).toContain(`href="/app/${account.slug}/practice"`);
    }
    as(seller);
    expect(await redirected(savePracticeRoomAction(form({})))).toBe(`/app/${account.slug}/settings?section=practice&saved=practice`);
    account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    expect(account.practiceRoomOff).toBe(true);
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.accountId, account.id), eq(auditLog.action, "practice.room_changed")));
    expect(audit).toMatchObject({ actorUserId: seller.id, details: { practiceRoom: false, practiceRoomOff: true } });
    for (const who of [seller, admin]) {
      as(who);
      expect(await layout(), who.role).not.toContain(`href="/app/${account.slug}/practice"`);
    }
    as(seller);
    await redirected(savePracticeRoomAction(form({ practiceRoom: "on" })));
    account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    expect(account.practiceRoomOff).toBe(false);
    // Not a member of the account: requireAccount's 404, nothing changes.
    holder.access = new Error("NEXT_NOT_FOUND");
    await expect(savePracticeRoomAction(form({}))).rejects.toThrow("NEXT_NOT_FOUND");
    expect((await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0].practiceRoomOff).toBe(false);
  });

  it("a member (not a super admin) starts a session, chats, scores it and sees the scorecard; Practise again starts a new one", async () => {
    as(seller);
    const start = await render();
    expect(start).toContain('data-practice-view="start"');
    // No fused buyers to pick any more. The owner-approved card redesign (1 Dec 2026): "Who do you want to practise
    // with?", the seven cards (one radio group), the quiet Surprise me line, the summary strip with the Customise control
    // at its end (the folded panel under it), then the bottom row: the start buttons and the two selects.
    expect(start).not.toContain('name="persona"');
    expect(start).not.toContain("data-practice-faces");
    expect(start).not.toContain("The six buyers you may meet");
    const [beforeFold, fold] = start.split('<details class="sas-pcustom sas-pcustom--strip" data-practice-customise="">');
    expect(fold).toBeDefined();
    const characterPart = beforeFold.slice(beforeFold.indexOf('data-practice-part="character"'));
    expect(characterPart).toContain('<legend class="sas-pcards-title"><h3 class="sas-heading" id="practice-cards-h">Who do you want to practise with?</h3></legend>');
    expect(characterPart).not.toContain(">Character<");
    expect(characterPart.indexOf("data-practice-cards")).toBeGreaterThan(0);
    expect(characterPart.indexOf('name="surprise"')).toBeGreaterThan(characterPart.indexOf('data-character="omar"'));
    expect(characterPart).toContain('<label class="sas-psurprise"><input type="checkbox" name="surprise" value="on"/>');
    expect([...start.matchAll(/data-character="([a-z]+)"/g)].map((m) => m[1])).toEqual(["auto", "maya", "tom", "daniel", "priya", "noa", "omar"]);
    expect(start.match(/name="character"/g)).toHaveLength(7);
    // The Autopilot card: the sparkles disc, the title and its line.
    expect(beforeFold).toMatch(/<label class="sas-pcard sas-pcard--auto" data-character="auto"><input type="radio" class="sas-sr" name="character" checked="" value="auto"\/><span class="sas-pcard__auto-icon" aria-hidden="true"><svg[^>]*>[\s\S]*?<\/svg><\/span><span class="sas-pcard__name">Autopilot<\/span><span class="sas-pcard__text">Picks who you most need to practise.<\/span><\/label>/);
    const SHORT = { maya: ["Polite, reserved", "Says little and avoids saying no."], tom: ["Friendly, talkative", "Long answers that drift off topic."], daniel: ["Careful, exact", "Wants specifics and will not be hurried."], priya: ["A negotiator", "Whatever is offered, asks for more."], noa: ["Busy, sceptical", "Brief answers; doubts what salespeople say."], omar: ["Blunt, impatient", "Says it straight and wants the point."] } as const;
    for (const id of ["maya", "tom", "daniel", "priya", "noa", "omar"] as const) {
      const c = CHARACTERS[id];
      // Face (84px, decoration), the name with the gender sign (named once: "a woman" / "a man"), the short label, the line.
      const card = new RegExp(`<label class="sas-pcard sas-buyer--${id}" data-character="${id}"><input type="radio" class="sas-sr" name="character" value="${id}"/><span class="sas-pface" data-face-size="84"><svg width="84" height="84"[^>]*aria-hidden="true"[^>]*>[\\s\\S]*?</svg></span><span class="sas-pcard__name">${c.name}${sign(id, c.gender)}</span><span class="sas-pcard__kind">${SHORT[id][0]}</span><span class="sas-pcard__text">${SHORT[id][1].replace(".", "\\.")}</span></label>`);
      expect(beforeFold, id).toMatch(card);
      const one = beforeFold.slice(beforeFold.indexOf(`data-character="${id}"`), beforeFold.indexOf("</label>", beforeFold.indexOf(`data-character="${id}"`)));
      expect(one.match(/aria-label="a (woman|man)"/g), id).toEqual([`aria-label="a ${c.gender}"`]);
      expect(one, id).not.toContain(c.temperament);
    }
    // The summary strip: the defaults server-rendered (all Autopilot), then the Customise control inside the strip.
    const strip = beforeFold.slice(beforeFold.indexOf('data-practice-summary-strip=""'));
    expect(strip).toContain('<p class="sas-psum__line" data-practice-summary-line=""><span class="sas-psum__part">Customer <strong data-practice-summary="customer">Autopilot</strong></span><span class="sas-psum__dot" aria-hidden="true">·</span><span class="sas-psum__part">Objections <strong data-practice-summary="objections">Autopilot</strong></span><span class="sas-psum__dot" aria-hidden="true">·</span><span class="sas-psum__part">Difficulty <strong data-practice-summary="difficulty">Autopilot</strong></span></p>');
    expect(fold.startsWith('<summary class="sas-pcustom__summary"><svg')).toBe(true);
    expect(fold).toMatch(/^<summary class="sas-pcustom__summary"><svg[^>]*>[\s\S]*?<\/svg>Customise<\/summary>/);
    const afterFold = fold.slice(fold.indexOf("</details>"));
    expect(afterFold.startsWith("</details></div>")).toBe(true);
    // The bottom row: the buttons, then Language and Playbook version (same names), after the panel.
    const row = afterFold.slice(afterFold.indexOf('data-practice-buttons=""'));
    expect(row.indexOf('name="mode"')).toBeLessThan(row.indexOf('name="language"'));
    expect(row.indexOf('name="language"')).toBeLessThan(row.indexOf('name="versionId"'));
    expect(row).toContain('<span class="sas-pselect"><label for="practice-lang">Language</label><select class="sas-select" id="practice-lang" name="language">');
    expect(row).toContain('<span class="sas-pselect"><label for="practice-ver">Playbook version</label><select class="sas-select" id="practice-ver" name="versionId">');
    expect(beforeFold).not.toContain('name="language"');
    expect(beforeFold).toContain('<input type="radio" class="sas-sr" name="character" checked="" value="auto"/>');
    expect(fold).not.toContain('name="character"');
    expect(fold).not.toContain('name="surprise"');
    expect([...fold.matchAll(/data-practice-part="([a-z]+)"/g)].map((m) => m[1])).toEqual(["customer", "objections", "difficulty"]);
    for (const name of ["profile", "objections", "difficulty"]) expect(start).toContain(`<input type="radio" name="${name}" checked="" value="auto"/>`);
    expect(start.match(/<input type="checkbox" name="objection" value="play:[a-z_]+"\/>/g)).toHaveLength(11);
    // Calls are off on this test deployment: one button, chat, and the note.
    expect(start).toContain('value="chat" name="mode"');
    expect(start).toContain("Start a chat");
    expect(start).not.toContain("Start a call");
    expect(start).toContain("Voice calls are off on this deployment, so practice is in chat.");
    // Tab 1 holds only the new-practice card: no history list, no coverage strip (they moved to their own tabs).
    expect(start).toContain('aria-current="page" data-practice-tab="room"');
    expect(start).not.toContain("data-practice-history");
    expect(start).not.toContain("data-practice-coverage");
    expect(start).not.toContain("data-practice-sessions=");

    const url = await redirected(actions.startPracticeAction(form({ character: "tom", profile: "auto", objections: "auto", objection: "play:someone_else_decides", difficulty: "medium", mode: "chat", language: "en" })));
    const sessionId = new URL(url, "http://x").searchParams.get("s")!;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId)))[0]).toMatchObject({
      personaId: "tom", mode: "chat", persona: { v: 2, character: { id: "tom", level: "mild" }, difficulty: "medium", objections: { mode: "focus", pool: [{ key: "play:someone_else_decides", must: true }] } },
    });
    // Without a model (no key) the turn is refused with a clear error, no line stored.
    expect(await redirected(actions.sendPracticeMessageAction(form({ sessionId, text: "Hi" })))).toContain("error=no_key");
    const oneConcern = [{ concern: 1, score: 3, found_behind: "no", evidence: "", advice: "Ask who else decides and what they worry about." }];
    holder.llm = new ScriptedLlm([buyer("Hello."), buyer("I need to ask my partner."), judge(scorecardInputV2({ questions_covered: [], objections: oneConcern, stance: { start: "open", end: "neutral", turns: [{ message: 2, direction: "down", note: "Pushed for a decision." }] } }))]);
    expect(await redirected(actions.sendPracticeMessageAction(form({ sessionId, text: "Hi, this is Ada" })))).toMatch(/#end$/);
    // Ending with one message: refused, no model call.
    expect(await redirected(actions.scorePracticeAction(form({ sessionId })))).toContain("error=too_short");
    await redirected(actions.sendPracticeMessageAction(form({ sessionId, text: "What would your partner worry about?" })));
    const open = await render({ s: sessionId });
    expect(open).toContain('data-practice-status="open"');
    expect(open).toContain("You · 2");
    // The header: the chosen character with the temperament, the level; the brief with the chosen objection.
    expect(open).toMatch(new RegExp(`<h2 id="practice-chat-h" class="sas-heading">Tom${sign("tom", "man")} · Friendly and talkative. Long answers that drift off topic.</h2>`));
    expect(open).toContain('data-practice-level="mild"');
    expect(open).toContain('class="sas-panel sas-pthread sas-buyer--tom"');
    expect(open).toMatch(/data-practice-head=""><span class="sas-pface" data-face-size="48"><svg width="48" height="48"[^>]*data-buyer-avatar="tom"/);
    expect(open).not.toContain("data-buyer-neutral");
    expect(open).toMatch(/sas-msg--buyer"><div class="sas-msg__meta"><span class="sas-msg__who">Tom<\/span>/);
    expect(open).toContain("Customer: A small business, the owner decides");
    expect(open).toContain("Practising: Someone else decides");
    expect(open).toContain('data-practice-composer=""');
    expect(open).toContain('data-practice-score="end"');
    expect(await redirected(actions.scorePracticeAction(form({ sessionId })))).toMatch(/#scorecard$/);
    const scored = await render({ s: sessionId });
    expect(scored).toContain('data-practice-scorecard="" data-practice-card-version="2"');
    // Criteria 4 × 7 and adapting 4, the objection 3: mean 3.875 → 72.
    expect(scored).toContain('data-practice-overall="72"');
    // The scorecard header: the 40px face and the name with the gender sign (owner, 1 Dec 2026).
    expect(scored).toMatch(new RegExp(`data-practice-card-buyer=""><span class="sas-pface" data-face-size="40"><svg width="40" height="40"[^>]*data-buyer-avatar="tom"[\\s\\S]*?<span>Tom${sign("tom", "man")}</span>`));
    // The recipe revealed, one row per objection, adapting, the stance timeline.
    expect(scored).toContain('data-practice-reveal-character="tom"');
    expect(scored).toContain("Level: Mild · started open");
    expect(scored).toContain("Customer: A small business, the owner decides");
    expect(scored).toContain("Best realistic result: an order");
    expect(scored).toMatch(/data-practice-card-objection="play:someone_else_decides" data-raised="yes">[\s\S]*?Someone else decides[\s\S]*?3\/5[\s\S]*?data-found-behind="no"[\s\S]*?What was behind it: that person worries about/);
    expect(scored).toContain('data-criterion="adapting"');
    expect(scored).not.toContain('data-criterion="objection"');
    expect(scored).toContain('data-practice-stance=""');
    expect(scored).toContain("Started open");
    expect(scored).toContain('data-stance-turn="down"');
    expect(scored).toContain("Ended neutral");
    expect(scored).toContain('href="#msg-2"');
    expect(scored).not.toContain('data-practice-composer=""');
    expect(scored).toContain('data-practice-again=""');
    const list = await render({ tab: "sessions" });
    expect(list).toContain(`data-practice-row="${sessionId}"`);
    expect(list).toContain('data-practice-score="72">72</td>');
    expect(list).toContain('<strong>Tom</strong><span class="sas-small">Friendly, talkative</span>');
    // Your practice counts it: Tom 72 once, the objection 3 of 5 once (not found behind).
    const progress = await render({ tab: "progress" });
    expect(progress).toContain('aria-current="page" data-practice-tab="progress"');
    expect(progress).toMatch(/data-practice-row="tom"[\s\S]*?72 · 1</);
    expect(progress).toMatch(/data-practice-row="play:someone_else_decides"[\s\S]*?3\.0 · 0 of 1</);
    const again = await redirected(actions.practiseAgainAction(form({ sessionId })));
    const next = new URL(again, "http://x").searchParams.get("s")!;
    expect(next).not.toBe(sessionId);
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, next)))[0]).toMatchObject({
      personaId: "tom", status: "open", mode: "chat", persona: { v: 2, difficulty: "medium", objections: { mode: "focus", pool: [{ key: "play:someone_else_decides" }] } },
    });
  });

  it("Autopilot: the character and objections hidden while open (the name and a neutral face), revealed on the scorecard", async () => {
    as(seller);
    holder.llm = null;
    const url = await redirected(actions.startPracticeAction(form({ mode: "chat", language: "en" })));
    const sessionId = new URL(url, "http://x").searchParams.get("s")!;
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId));
    if (!isRecipe(row.persona)) throw new Error("not a recipe");
    const name = CHARACTERS[row.persona.character.id].name;
    expect(row.persona.hidden).toEqual({ character: true, objections: true });
    expect(row.persona.objections.mode).toBe("autopilot");
    const open = await render({ s: sessionId });
    // Hidden mode keeps the gender mark (the face and the name always show).
    expect(open).toMatch(new RegExp(`<h2 id="practice-chat-h" class="sas-heading">${name}${sign(row.persona.character.id, CHARACTERS[row.persona.character.id].gender)}</h2>`));
    expect(open).toMatch(/data-practice-head=""><span class="sas-pface"[^>]*><svg[^>]*data-buyer-neutral=""/);
    expect(open).not.toContain(CHARACTERS[row.persona.character.id].temperament);
    expect(open).not.toContain("data-practice-level");
    expect(open).toContain("Read the buyer: the scorecard will show who they were.");
    const list = await render({ tab: "sessions" });
    expect(list).toMatch(new RegExp(`data-practice-row="${sessionId}"[\\s\\S]*?data-buyer-neutral=""[\\s\\S]*?<strong>${name}</strong><span class="sas-small">Hidden until the scorecard</span>`));
    holder.llm = new ScriptedLlm([buyer("Yes?"), buyer("Not sure."), judge(scorecardInputV2({ questions_covered: [] }))]);
    await redirected(actions.sendPracticeMessageAction(form({ sessionId, text: "Hi" })));
    await redirected(actions.sendPracticeMessageAction(form({ sessionId, text: "How do you plan today?" })));
    await redirected(actions.scorePracticeAction(form({ sessionId })));
    const scored = await render({ s: sessionId });
    expect(scored).toContain(CHARACTERS[row.persona.character.id].temperament);
    expect(scored).not.toContain("data-buyer-neutral");
    // The pool's must-raise and raised ones are shown; the rest folded away.
    expect(scored).toContain('data-practice-pool-rest=""');
    expect(scored.match(/data-raised="yes"/g)).toHaveLength(2);
  });

  it("version 1 sessions keep working: an open one continues and is scored with the version 1 prompt and judge; past ones render as before", async () => {
    as(seller);
    const s = await startPracticeSession(db, account.id, seller.id, { language: "en" });
    if (!s.ok) throw new Error();
    await asVersion1(db, s.sessionId, "partner");
    const open = await render({ s: s.sessionId });
    expect(open).toMatch(new RegExp(`<h2 id="practice-chat-h" class="sas-heading">Tom${sign("tom", "man")} · Needs to think it over with a partner</h2>`));
    expect(open).toContain('class="sas-panel sas-pthread sas-buyer--tom"');
    expect(open).not.toContain("data-practice-brief=");
    const llm = new ScriptedLlm([buyer("Hello."), buyer("I need to ask my partner."), judge(scorecardInput({ questions_covered: [] }))]);
    holder.llm = llm;
    await redirected(actions.sendPracticeMessageAction(form({ sessionId: s.sessionId, text: "Hi, this is Sol" })));
    await redirected(actions.sendPracticeMessageAction(form({ sessionId: s.sessionId, text: "What would your partner worry about?" })));
    // The version 1 prompt ("How you feel about buying", "Your concern") and the version 1 judge.
    const turn = llm.requests[0] as LlmRequest;
    expect(turn.system[0]).toContain("\n\nHow you feel about buying\n");
    expect(turn.system[0]).toContain("\n\nYour concern\nYou say you need to think it over with your partner.");
    await redirected(actions.scorePracticeAction(form({ sessionId: s.sessionId })));
    const judgeReq = llm.requests[2] as LlmRequest;
    expect(judgeReq.system[0]).not.toContain("adapted to this buyer's manner");
    expect(String(judgeReq.messages[0].content)).toContain("<buyer_sheet>\nBuyer: Tom, Needs to think it over with a partner (medium).");
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(row.status).toBe("scored");
    expect(row.scorecard).toMatchObject({ overall: 75 });
    expect(row.scorecard).not.toHaveProperty("v");
    const scored = await render({ s: s.sessionId });
    expect(scored).toContain('data-practice-card-version="1"');
    expect(scored).toContain('data-criterion="objection"');
    expect(scored).not.toContain('data-criterion="adapting"');
    expect(scored).toMatch(new RegExp(`<span>Tom${sign("tom", "man")}, Needs to think it over with a partner</span>`));
    expect(scored).not.toContain("data-practice-reveal");
    // Past sessions: a version 1 session shows with its mapped character and its objection.
    const list = await render({ tab: "sessions" });
    expect(list).toMatch(new RegExp(`data-practice-row="${s.sessionId}"[\\s\\S]*?<strong>Tom</strong><span class="sas-small">Friendly, talkative</span>[\\s\\S]*?data-practice-raised="">Someone else decides<`));
    // A version 1 snapshot stored before buyers had names shows the template's name.
    const { name: _old, ...oldPersona } = row.persona as PracticePersona;
    void _old;
    await db.update(practiceSessions).set({ persona: oldPersona }).where(eq(practiceSessions.id, s.sessionId));
    expect(await render({ tab: "sessions" })).toContain("<strong>Tom</strong>");
    expect(await render({ s: s.sessionId })).toMatch(new RegExp(`Tom${sign("tom", "man")}, Needs to think it over with a partner`));
    // Practise again: a version 2 session with that buyer's character and objection.
    const again = new URL(await redirected(actions.practiseAgainAction(form({ sessionId: s.sessionId }))), "http://x").searchParams.get("s")!;
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, again)))[0]).toMatchObject({
      personaId: "tom", persona: { v: 2, character: { id: "tom" }, objections: { mode: "focus", pool: [{ key: "play:someone_else_decides" }] } },
    });
  });

  it("smart autopilot reads the person's own scored sessions: difficulty and coverage", async () => {
    const u = (await db.insert(users).values({ clerkId: "pq", email: "q@p.test", firstName: "Q", role: "user" }).returning())[0];
    const first = await startPracticeSession(db, account.id, u.id, { language: "en" });
    if (!first.ok) throw new Error();
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, first.sessionId)))[0].persona).toMatchObject({ difficulty: "easy" });
    // Two scored sessions (one of them version 1): the third is medium.
    for (const [i, template] of [[0, null], [1, "price"]] as const) {
      const x = await startPracticeSession(db, account.id, u.id, { language: "en", choice: { character: "noa" } });
      if (!x.ok) throw new Error();
      if (template) await asVersion1(db, x.sessionId, template);
      await db.update(practiceSessions).set({ status: "scored", scorecard: { overall: 40 + i * 20 } as never }).where(eq(practiceSessions.id, x.sessionId));
    }
    const third = await startPracticeSession(db, account.id, u.id, { language: "en" });
    if (!third.ok) throw new Error();
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, third.sessionId)))[0].persona).toMatchObject({ difficulty: "medium" });
    // Another person's history does not count.
    const fresh = await startPracticeSession(db, account.id, (await db.insert(users).values({ clerkId: "pr", email: "r@p.test", firstName: "R", role: "user" }).returning())[0].id, { language: "en" });
    if (!fresh.ok) throw new Error();
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, fresh.sessionId)))[0].persona).toMatchObject({ difficulty: "easy" });
  });

  it("another account's session id shows the start view, not the session", async () => {
    as(admin, other);
    const s = await startPracticeSession(db, account.id, admin.id, { language: "en" });
    if (!s.ok) throw new Error();
    const html = renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: other.slug }), searchParams: Promise.resolve({ s: s.sessionId }) }));
    expect(html).toContain('data-practice-view="start"');
  });
});
