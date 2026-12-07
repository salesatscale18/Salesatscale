/**
 * The Simulation room's three tabs (owner-approved, 1 Dec 2026) on PGlite, no model call:
 * - the tab row (real links, aria-current, the Past sessions count) on every tab; the room's switch and the access
 *   rules on each (a member sees only their own; "Your practice" is the viewer's own, a super admin's too);
 * - "Your practice": the figures (sessions, calls and chats, average, last five against the first five, time practised
 *   with the chat cap and this week's minutes, the level and its note), the chart (12 points, oldest first; an empty
 *   state under two), the breakdowns by character, objection (with what was found behind it and the not practised
 *   line) and skill; a person with no sessions: the empty states;
 * - "What Autopilot picks next" is the real picker's result (buildRecipe on Autopilot with the preview seed), and
 *   "Start this call" starts exactly those picks; with company customer profiles (P2) the preview names the customer
 *   too, starts with it, and "By customer" shows;
 * - "Past sessions": rows, version 1 sessions with their mapped character, filters as GET parameters, 20 per page and
 *   "Show more"; the session view's back link returns to the tab the person came from, else Past sessions.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { eq } from "drizzle-orm";
import { practiceSessions, sellerAccounts, users, voiceSessions, type SellerAccount, type User } from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/db";
import { asVersion1 } from "../helpers/practice-v1";
import type { CharacterId, PracticeScorecardV2 } from "@/lib/practice/types";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "app.example.com" }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion } = await import("@/lib/agent/service");
const { startPracticeSession, storePracticeLine, practiceHistory } = await import("@/lib/practice/service");
const { buildRecipe } = await import("@/lib/practice/recipe");
const { createProfile, profilesForSession, objectionNotes } = await import("@/lib/practice/profiles");
const { previewSeed, weekStartIn, sessionSeconds, sessionCharacter, CHAT_CAP_SEC } = await import("@/lib/practice/progress");
const actions = await import("@/app/app/[account]/practice/actions");
const { default: PracticePage } = await import("@/app/app/[account]/practice/page");
const { agentVersions } = await import("@/db/schema");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let mate: User;
let account: SellerAccount;

const as = (user: User) => {
  holder.access = { account, user, actingAs: user.role === "super_admin", role: user.role === "super_admin" ? "platform_admin" : "seller_admin" };
};
type Page = (p: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>> }) => Promise<ReactElement>;
const render = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await (PracticePage as unknown as Page)({ params: Promise.resolve({ account: account.slug }), searchParams: Promise.resolve(sp) }));
const redirected = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { const url = (e as { url?: string }).url; if (url) return url; throw e; }
  throw new Error("no redirect");
};

const DAY = 86_400_000;
/**
 * A fixed "now" for the whole file: Thu 3 Dec 2026 12:00 UTC (14:00 in Asia/Jerusalem, the account's zone), mid-week,
 * so "this week" (from Monday 30 Nov in the zone) holds exactly the sessions of today. The page reads `new Date()`, so
 * the clock is pinned (Date only, PGlite's timers run as usual) rather than passed in; with the real date the sessions
 * seeded "today" fell out of this week right after midnight on a Monday in Jerusalem.
 */
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const card = (overall: number, objections: { key: string; score: number; found: boolean }[], crit = 4): PracticeScorecardV2 => ({
  v: 2, overall, outcome: overall >= 70 ? "won" : "open", summary: "", questionsCovered: [], strengths: [], improvements: [], moments: [], model: "m",
  criteria: (["opening", "discovery", "listening", "recommendation", "price", "closing", "rules", "adapting"] as const).map((id) => ({ id, score: id === "rules" ? null : id === "opening" ? 5 : crit, evidence: "", advice: "" })),
  objections: objections.map((o) => ({ key: o.key, score: o.score, foundBehind: o.found, evidence: "", advice: "" })),
  objectionScore: objections.length ? objections.reduce((a, o) => a + o.score, 0) / objections.length : null,
  stance: { start: "neutral", end: "neutral", turns: [] },
});

/** A session of `user` with the given character and objection, created `daysAgo`; scored when `overall` is given. */
async function seed(user: User, o: { character: CharacterId; key?: string; mode?: "voice" | "chat"; daysAgo: number; overall?: number; score?: number; found?: boolean; callSec?: number[]; chatMin?: number }) {
  const s = await startPracticeSession(db, account.id, user.id, { language: "en", mode: o.mode ?? "chat", choice: { character: o.character, objections: o.key ? { mode: "pick", keys: [o.key] } : { mode: "none" }, difficulty: "medium" } });
  if (!s.ok) throw new Error(s.reason);
  const at = new Date(NOW - o.daysAgo * DAY);
  await db.update(practiceSessions).set({
    createdAt: at,
    ...(o.overall !== undefined ? { status: "scored" as const, scoredAt: new Date(at.getTime() + 60_000), scorecard: card(o.overall, o.key ? [{ key: o.key, score: o.score ?? 3, found: !!o.found }] : []) } : {}),
  }).where(eq(practiceSessions.id, s.sessionId));
  for (const sec of o.callSec ?? []) {
    await db.insert(voiceSessions).values({ accountId: account.id, conversationId: s.conversationId, isTest: true, status: "ended", model: "scripted", mode: "scripted", durationSec: sec, createdAt: at, startedByUserId: user.id, ticketHash: crypto.randomUUID() });
  }
  if (o.chatMin !== undefined) {
    await storePracticeLine(db, { accountId: account.id, conversationId: s.conversationId, actor: "human", body: "Hi", language: "en", userId: user.id, at });
    await storePracticeLine(db, { accountId: account.id, conversationId: s.conversationId, actor: "buyer", body: "Yes?", language: "en", at: new Date(at.getTime() + o.chatMin * 60_000) });
  }
  return s;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW, shouldAdvanceTime: true });
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "ta", email: "admin@t.test", firstName: "Ada", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "ts", email: "seller@t.test", firstName: "Sol", role: "user" }).returning();
  [mate] = await db.insert(users).values({ clerkId: "tm", email: "mate@t.test", firstName: "Mo", role: "user" }).returning();
  const p = parseCreateAccount({ tradeName: "Tabsco", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "1000", ownerName: "O", ownerEmail: "tabs@x.test" });
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  const id = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  await ensureDraftVersion(db, id);
  account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id)))[0];
});
afterAll(async () => {
  vi.useRealTimers();
  await tdb.close();
});

describe("time practised", () => {
  it("calls: their voice sessions' durations; chats: first to last message, capped at 30 minutes; the week starts on Monday in the zone", () => {
    const at = new Date(Date.UTC(2026, 11, 1, 10));
    const times = { calls: new Map([["c", [{ sec: 90, at }, { sec: 30, at }]]]), chats: new Map([["h", { first: at, last: new Date(at.getTime() + 50 * 60_000) }], ["k", { first: at, last: new Date(at.getTime() + 5 * 60_000) }]]) };
    expect(sessionSeconds({ mode: "voice", conversationId: "c" }, times).sec).toBe(120);
    expect(sessionSeconds({ mode: "chat", conversationId: "h" }, times).sec).toBe(CHAT_CAP_SEC);
    expect(sessionSeconds({ mode: "chat", conversationId: "k" }, times).sec).toBe(300);
    expect(sessionSeconds({ mode: "chat", conversationId: "none" }, times).sec).toBe(0);
    // Tuesday 1 Dec 2026 → Monday 30 Nov; a Sunday late evening in Jerusalem is still that week.
    expect(weekStartIn(at, "Asia/Jerusalem")).toBe("2026-11-30");
    expect(weekStartIn(new Date(Date.UTC(2026, 10, 29, 21, 30)), "Asia/Jerusalem")).toBe("2026-11-23");
    expect(weekStartIn(new Date(Date.UTC(2026, 10, 29, 22, 30)), "Asia/Jerusalem")).toBe("2026-11-30");
  });
});

describe("the three tabs", () => {
  it("a person with no sessions: the tab row (count 0) and the empty states; the room's tab holds only the new-practice card", async () => {
    as(mate);
    const room = await render();
    expect(room).toMatch(/<nav aria-label="Simulation room sections" class="sas-tabs sas-ptabs" data-practice-tabs="">/);
    expect(room).toContain(`href="/app/${account.slug}/practice" aria-current="page" data-practice-tab="room"`);
    expect(room).toContain(`href="/app/${account.slug}/practice?tab=progress" data-practice-tab="progress"`);
    expect(room).toContain('data-practice-sessions-count="">0<');
    expect(room).toContain('data-practice-start=""');
    expect(room).not.toContain("data-practice-progress");
    const progress = await render({ tab: "progress" });
    expect(progress).toContain('aria-current="page" data-practice-tab="progress"');
    expect(progress).toContain('data-practice-chart-empty=""');
    expect(progress).not.toContain("data-practice-chart=");
    expect(progress).toMatch(/data-practice-figure="scored">[\s\S]*?data-practice-figure-value="">0</);
    expect(progress).toMatch(/data-practice-figure="level">[\s\S]*?Easy[\s\S]*?Medium after 2 more scored sessions/);
    expect(progress.match(/>not yet</g)).toHaveLength(6);
    expect(progress).toContain("No objection raised in a scored session yet.");
    expect(progress).toContain("Your skills show here after your first scorecard.");
    const sessions = await render({ tab: "sessions" });
    expect(sessions).toContain('aria-current="page" data-practice-tab="sessions"');
    expect(sessions).toContain('data-practice-sessions-empty=""');
  });

  it("the room's switch closes all three tabs", async () => {
    as(seller);
    await db.update(sellerAccounts).set({ practiceRoomOff: true }).where(eq(sellerAccounts.id, account.id));
    account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    as(seller);
    try {
      for (const tab of ["room", "progress", "sessions"]) await expect(render({ tab })).rejects.toThrow("NEXT_NOT_FOUND");
    } finally {
      await db.update(sellerAccounts).set({ practiceRoomOff: false }).where(eq(sellerAccounts.id, account.id));
      account = (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];
    }
  });

  it("Your practice: the figures, the chart and every breakdown from the person's own sessions", async () => {
    // Eight scored version 2 sessions (Maya, Tom, Daniel; Omar, Noa, Priya never), one version 1, two unscored.
    const plan: { character: CharacterId; key: string; overall: number; score: number; found: boolean; mode: "voice" | "chat"; daysAgo: number }[] = [
      { character: "maya", key: "play:too_expensive", overall: 40, score: 2, found: false, mode: "voice", daysAgo: 20 },
      { character: "tom", key: "play:proof", overall: 50, score: 3, found: true, mode: "chat", daysAgo: 18 },
      { character: "maya", key: "play:too_expensive", overall: 45, score: 2, found: true, mode: "voice", daysAgo: 16 },
      { character: "daniel", key: "play:not_now", overall: 60, score: 4, found: true, mode: "chat", daysAgo: 14 },
      { character: "tom", key: "play:proof", overall: 70, score: 4, found: false, mode: "voice", daysAgo: 12 },
      { character: "daniel", key: "play:not_now", overall: 80, score: 5, found: true, mode: "chat", daysAgo: 10 },
      { character: "maya", key: "play:proof", overall: 75, score: 4, found: true, mode: "voice", daysAgo: 8 },
      { character: "tom", key: "play:not_now", overall: 85, score: 5, found: true, mode: "chat", daysAgo: 6 },
    ];
    for (const x of plan) await seed(seller, { ...x, callSec: x.mode === "voice" ? [240] : undefined, chatMin: x.mode === "chat" ? 10 : undefined });
    // A version 1 scored session (partner → Tom), and two unscored ones: a call this week (180 s) and a long chat (45 min, capped).
    const v1 = await seed(seller, { character: "tom", key: "play:someone_else_decides", overall: 65, daysAgo: 4, chatMin: 5 });
    await asVersion1(db, v1.sessionId, "partner");
    await db.update(practiceSessions).set({ scorecard: { overall: 65, outcome: "next_step", summary: "", criteria: [{ id: "opening", score: 3, evidence: "", advice: "" }, { id: "objection", score: 2, evidence: "", advice: "" }], questionsCovered: [], strengths: [], improvements: [], moments: [], model: "m" } }).where(eq(practiceSessions.id, v1.sessionId));
    await seed(seller, { character: "priya", mode: "voice", daysAgo: 0, callSec: [120, 60] });
    await seed(seller, { character: "noa", key: "play:competitor", mode: "chat", daysAgo: 0.01, chatMin: 45 });
    // Someone else's session never counts.
    await seed(mate, { character: "omar", key: "play:proof", overall: 10, daysAgo: 1 });

    as(seller);
    const html = await render({ tab: "progress" });
    const fig = (id: string) => new RegExp(`data-practice-figure="${id}">[\\s\\S]*?data-practice-figure-value="">([^<]+)<`).exec(html)![1];
    expect(fig("scored")).toBe("9");
    expect(html).toContain("11 started · 5 calls, 6 chats");
    // Average of the nine overall scores (incl. version 1): (40+50+45+60+70+80+75+85+65)/9 = 63.3.
    expect(fig("average")).toBe("63");
    // Oldest first: 40 50 45 60 70 80 75 85 65 → the first five average 53, the last five (70 80 75 85 65) 75: up 22.
    expect(html).toMatch(/Last five: 75, up 22 on your first five/);
    // Time: calls 4×240 + 180 = 1140 s; chats 4×10 + 5 + 30 (capped) min = 4500 s → 5640 s = 94 min.
    expect(fig("minutes")).toBe("94");
    // This week (from Monday 30 Nov; now is Thursday 3 Dec): the two sessions of today, 180 s + 30 min (capped) = 33;
    // the version 1 session four days ago (Sunday 29 Nov) is last week's.
    expect(html).toContain("33 min this week");
    // The level: autopilot's: the last five (newest first) 65 85 75 80 70 average 75 → hard.
    expect(fig("level")).toBe("Hard");
    expect(html).toContain("Your last five average 75: Hard stays while it is 75 or more");
    // The chart: nine points, oldest first, the last one labelled; the level line at 75; the table with the same numbers.
    expect([...html.matchAll(/data-practice-chart-point="(\d+)"/g)].map((m) => Number(m[1]))).toEqual([40, 50, 45, 60, 70, 80, 75, 85, 65]);
    expect(html).toMatch(/<svg class="sas-pchart" viewBox="0 0 560 190" role="img" aria-label="Score per session: 9 scored sessions from [^"]+, from 40 to 65 of 100\."/);
    expect(html).toContain('data-practice-chart-level="75"');
    expect(html).toContain("Hard unlocks at 75");
    expect(html).toMatch(/<details class="sas-pchart__table" data-practice-chart-table=""><summary>Show as table<\/summary>/);
    expect(html.match(/<td class="sas-num" style="text-align:end">\d+<\/td>/g)).toHaveLength(9);
    // By character (version 2 sessions, as autopilot counts them): Maya 53·3, Tom 68·3, Daniel 70·2; the rest not yet.
    const row = (id: string) => new RegExp(`data-practice-row="${id}"[^>]*>[\\s\\S]*?class="sas-pbar__value sas-num">([^<]+)<`).exec(html)![1];
    expect([row("maya"), row("tom"), row("daniel"), row("priya"), row("noa"), row("omar")]).toEqual(["53 · 3", "68 · 3", "70 · 2", "not yet", "not yet", "not yet"]);
    expect(html).toMatch(/title="Maya: average 53 of 100 over 3 sessions"/);
    // By objection: weakest first; average of 5 and found x of y.
    expect([...html.matchAll(/data-practice-row="(play:[a-z_]+)"/g)].map((m) => m[1])).toEqual(["play:too_expensive", "play:proof", "play:not_now"]);
    expect(row("play:too_expensive")).toBe("2.0 · 1 of 2");
    expect(row("play:proof")).toBe("3.7 · 2 of 3");
    expect(row("play:not_now")).toBe("4.7 · 3 of 3");
    expect(html).toMatch(/data-practice-not-yet=""> Not yet practised: Already has something, Another supplier offered less, Needs to think it over/);
    expect(html).not.toMatch(/Not yet practised:[^<]*Too expensive/);
    // By skill: strongest first; opening 5 (eight times) and the version 1 opening 3 → 4.8; objections include version 1's 2.
    const skills = [...html.slice(html.indexOf('data-practice-by="skill"')).matchAll(/data-practice-row="([a-z]+)"[^>]*><span class="sas-pbar__name">[^<]+<\/span>[\s\S]*?class="sas-pbar__value sas-num">([0-9.]+)</g)]
      .map((m) => [m[1], m[2]]).filter(([id]) => !["maya", "tom", "daniel", "priya", "noa", "omar"].includes(id));
    expect(skills[0]).toEqual(["opening", "4.8"]);
    // The concerns: the eight version 2 means (2 3 2 4 4 5 4 5) and version 1's criterion 2 → 31 / 9 = 3.4.
    expect(skills.find(([id]) => id === "objections")).toEqual(["objections", "3.4"]);
    expect(skills.map(([id]) => id)).not.toContain("rules");
  });

  it("What Autopilot picks next is the real picker's result, and Start this call starts exactly those picks", async () => {
    as(seller);
    const html = await render({ tab: "progress" });
    const character = /data-practice-next-character="([a-z]+)"/.exec(html)![1];
    const objection = /data-practice-next-objection="([^"]+)"/.exec(html)?.[1] ?? null;
    const difficulty = /data-practice-next-difficulty="([a-z]+)"/.exec(html)![1];
    // The same picker (buildRecipe on Autopilot) with the preview's seed.
    const history = await practiceHistory(db, account.id, seller.id);
    const [draft] = await db.select().from(agentVersions).where(eq(agentVersions.accountId, account.id));
    const real = buildRecipe({ account, playbook: draft.playbook, catalog: null, language: "en", sessionId: previewSeed(seller.id, history), choice: {}, history });
    expect(character).toBe(real.character.id);
    expect(objection).toBe(real.objections.pool.find((e) => e.must)?.key ?? null);
    expect(difficulty).toBe(real.difficulty);
    // Stable: the same preview on the next render.
    expect(/data-practice-next-character="([a-z]+)"/.exec(await render({ tab: "progress" }))![1]).toBe(character);
    // Start this call: its hidden fields through the real start action.
    const formHtml = /<form class="sas-pnext__start" data-practice-next-start=""[^>]*>([\s\S]*?)<\/form>/.exec(html)![1];
    const f = new FormData();
    for (const m of formHtml.matchAll(/<input type="hidden" name="([a-zA-Z]+)" value="([^"]*)"\/>/g)) f.set(m[1], m[2]);
    expect(f.get("mode")).toBe("chat"); // calls are off on this test deployment
    const url = await redirected(actions.startPracticeAction(f));
    const id = new URL(url, "http://x").searchParams.get("s")!;
    const [s] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, id));
    expect(s.persona).toMatchObject({ v: 2, character: { id: character }, difficulty });
    const pool = (s.persona as { objections: { pool: { key: string; must: boolean }[] } }).objections.pool;
    expect(pool.find((e) => e.must)?.key ?? null).toBe(objection);
  });

  it("Past sessions: the person's own, newest first; v1 with its mapped character; filters as GET parameters; 20 per page and Show more", async () => {
    as(seller);
    const html = await render({ tab: "sessions" });
    const rows = [...html.matchAll(/<tr data-practice-row="([0-9a-f-]+)">/g)].map((m) => m[1]);
    const mine = await db.select().from(practiceSessions).where(eq(practiceSessions.userId, seller.id));
    expect(rows).toHaveLength(mine.length);
    expect(html).toContain(`data-practice-sessions-count="">${mine.length}<`);
    expect(rows).toEqual([...mine].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((s) => s.id));
    // A call's length is its duration; a chat's its messages; not scored: a pill and no score.
    expect(html).toMatch(/data-practice-length="">3:00</);
    expect(html).toMatch(/data-practice-length="">1 messages</);
    expect(html).toContain('data-practice-outcome="none">Not scored yet<');
    expect(html).toContain("None raised yet");
    // Each row links to its session with the way back.
    expect(html).toContain(`href="/app/${account.slug}/practice?s=${rows[0]}&amp;from=sessions"`);
    // Filters (GET, no JS needed).
    expect(html).toMatch(/<form class="sas-filters sas-psess__filters" aria-label="Filter sessions" data-practice-filters="" action="\/app\/[a-z0-9-]+\/practice" method="get"><input type="hidden" name="tab" value="sessions"\/>/);
    const only = (sp: Record<string, string>) => render({ tab: "sessions", ...sp }).then((h) => [...h.matchAll(/<tr data-practice-row="([0-9a-f-]+)">/g)].length);
    // By character, version 1 sessions with their mapped character (partner → Tom).
    const count = (id: string) => mine.filter((s) => sessionCharacter(s) === id).length;
    expect(count("tom")).toBeGreaterThanOrEqual(4);
    for (const id of ["maya", "tom", "daniel", "priya", "noa"]) expect(await only({ character: id }), id).toBe(count(id));
    expect(await only({ mode: "voice" })).toBe(mine.filter((s) => s.mode === "voice").length);
    expect(await only({ status: "scored" })).toBe(9);
    expect(await only({ status: "open" })).toBe(mine.length - 9);
    // Omar has no scored session (the Start this call one may be his, unscored): none match, the empty line shows.
    expect(await only({ character: "omar" })).toBe(count("omar"));
    expect(await only({ character: "omar", status: "scored" })).toBe(0);
    expect(await render({ tab: "sessions", character: "omar", status: "scored" })).toContain('data-practice-sessions-none=""');
    // Paging: 25 sessions → 20 and Show more; show=40 → all.
    for (let i = 0; i < 25 - mine.length; i++) await seed(seller, { character: "noa", daysAgo: 30 + i, chatMin: 1 });
    const page1 = await render({ tab: "sessions" });
    expect(page1.match(/<tr data-practice-row=/g)).toHaveLength(20);
    expect(page1).toContain("Showing 20 of 25");
    expect(page1).toContain(`href="/app/${account.slug}/practice?tab=sessions&amp;show=40" data-practice-more=""`);
    const page2 = await render({ tab: "sessions", show: "40" });
    expect(page2.match(/<tr data-practice-row=/g)).toHaveLength(25);
    expect(page2).not.toContain("data-practice-more");
    // Filters stay in the Show more link (more than 20 of Noa's).
    for (let i = 0; i < 8; i++) await seed(seller, { character: "noa", daysAgo: 60 + i, chatMin: 1 });
    expect(await render({ tab: "sessions", character: "noa" })).toContain("?tab=sessions&amp;character=noa&amp;show=40");
  });

  it("access: a member sees only their own on Past sessions and Your practice; a super admin's list has all, their practice their own", async () => {
    const mateRow = (await db.select().from(practiceSessions).where(eq(practiceSessions.userId, mate.id)))[0];
    as(seller);
    expect(await render({ tab: "sessions" })).not.toContain(mateRow.id);
    as(mate);
    const mates = await render({ tab: "sessions" });
    expect(mates).toContain(mateRow.id);
    expect(mates.match(/<tr data-practice-row=/g)).toHaveLength(1);
    expect(/data-practice-figure="scored">[\s\S]*?data-practice-figure-value="">(\d+)</.exec(await render({ tab: "progress" }))![1]).toBe("1");
    as(admin);
    expect(await render({ tab: "sessions", show: "100" })).toContain(mateRow.id);
    // The super admin has no sessions of their own: their practice is empty.
    expect(/data-practice-figure="scored">[\s\S]*?data-practice-figure-value="">(\d+)</.exec(await render({ tab: "progress" }))![1]).toBe("0");
  });

  it("the session view's back link: to the tab the person came from, else Past sessions", async () => {
    as(seller);
    const [s] = await db.select().from(practiceSessions).where(eq(practiceSessions.userId, seller.id)).limit(1);
    const back = (h: string) => /<a class="[^"]*" href="([^"]+)" data-practice-back="([a-z]+)">[\s\S]*?<\/svg>([^<]+)<\/a>/.exec(h)!.slice(1);
    expect(back(await render({ s: s.id }))).toEqual([`/app/${account.slug}/practice?tab=sessions`, "sessions", "Past sessions"]);
    expect(back(await render({ s: s.id, from: "progress" }))).toEqual([`/app/${account.slug}/practice?tab=progress`, "progress", "Your practice"]);
    expect(back(await render({ s: s.id, from: "room" }))).toEqual([`/app/${account.slug}/practice`, "room", "Simulation room"]);
    expect(back(await render({ s: s.id, from: "elsewhere" }))[1]).toBe("sessions");
    // The session view is not a tab: no tab row.
    expect(await render({ s: s.id })).not.toContain("data-practice-tabs");
  });
});

describe("with company customer profiles (P2)", () => {
  it("What Autopilot picks next also names the customer, and Start this call starts with it; By customer lists the practised ones, then the generic one", async () => {
    as(seller);
    // No company profiles yet: no customer line, no By customer.
    const before = await render({ tab: "progress" });
    expect(before).not.toContain("data-practice-next-profile");
    expect(before).not.toContain('data-practice-by="customer"');
    const actor = { userId: admin.id, actingAs: true };
    const value = { situation: "", answers: {}, readiness: "considering" as const, goodOutcome: "meeting" as const, language: null };
    const studio = await createProfile(db, actor, account.id, { ...value, title: "Design studio, two partners", who: "You are one of two partners of a small design studio." });
    const shop = await createProfile(db, actor, account.id, { ...value, title: "Bike shop, owner decides", who: "You own a bike shop with one mechanic." });
    // Hebrew only: not offered to the preview's English session.
    await createProfile(db, actor, account.id, { ...value, title: "Hebrew only", who: "You run a bakery.", language: "he" });
    const html = await render({ tab: "progress" });
    const character = /data-practice-next-character="([a-z]+)"/.exec(html)![1];
    const profile = /data-practice-next-profile="([^"]+)"/.exec(html)![1];
    const objection = /data-practice-next-objection="([^"]+)"/.exec(html)?.[1] ?? null;
    const difficulty = /data-practice-next-difficulty="([a-z]+)"/.exec(html)![1];
    // The same picker with the preview's seed, the English session's profiles and the notes.
    const history = await practiceHistory(db, account.id, seller.id);
    const [draft] = await db.select().from(agentVersions).where(eq(agentVersions.accountId, account.id));
    const real = buildRecipe({
      account, playbook: draft.playbook, catalog: null, language: "en", sessionId: previewSeed(seller.id, history), choice: {}, history,
      profiles: await profilesForSession(db, account.id, "en"), notes: await objectionNotes(db, account.id),
    });
    expect([character, profile, objection, difficulty]).toEqual([real.character.id, real.profile.id, real.objections.pool.find((e) => e.must)?.key ?? null, real.difficulty]);
    expect([studio.id, shop.id, "generic"]).toContain(profile);
    // The line names the customer by title, with its reason.
    const line = /data-practice-next-profile="[^"]+"><strong>([^<]+)<\/strong> · ([^<]+)</.exec(html)!;
    expect(line[1]).toBe(real.profile.title);
    expect(line[2]).toBe(profile === "generic" ? "the general customer, now and then beside your own." : "you have not sold to this customer yet.");
    // Start this call: its hidden fields through the real start action start exactly the preview.
    const formHtml = /<form class="sas-pnext__start" data-practice-next-start=""[^>]*>([\s\S]*?)<\/form>/.exec(html)![1];
    const f = new FormData();
    for (const m of formHtml.matchAll(/<input type="hidden" name="([a-zA-Z]+)" value="([^"]*)"\/>/g)) f.set(m[1], m[2]);
    expect(f.get("profile")).toBe(profile);
    const id = new URL(await redirected(actions.startPracticeAction(f)), "http://x").searchParams.get("s")!;
    const [s] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, id));
    expect(s.persona).toMatchObject({ v: 2, character: { id: character }, profile: { id: profile, title: real.profile.title }, difficulty });
    const pool = (s.persona as { objections: { pool: { key: string; must: boolean }[] } }).objections.pool;
    expect(pool.find((e) => e.must)?.key ?? null).toBe(objection);
    // By customer: none practised with the studio yet, so only the generic row (the seller's earlier sessions are generic).
    const by = (h: string) => h.slice(h.indexOf('data-practice-by="customer"'), h.indexOf('data-practice-by="objection"'));
    const rows = (h: string) => [...by(h).matchAll(/data-practice-row="([^"]+)"/g)].map((m) => m[1]);
    expect(rows(html)).toEqual(["generic"]);
    // A scored session with the studio: it shows, before the generic one.
    const started = await startPracticeSession(db, account.id, seller.id, { language: "en", mode: "chat", choice: { character: "maya", profile: studio.id, objections: { mode: "none" }, difficulty: "medium" } });
    if (!started.ok) throw new Error(started.reason);
    await db.update(practiceSessions).set({ status: "scored", scoredAt: new Date(), scorecard: card(64, []) }).where(eq(practiceSessions.id, started.sessionId));
    const after = await render({ tab: "progress" });
    expect(rows(after)).toEqual([studio.id, "generic"]);
    expect(by(after)).toContain('title="Design studio, two partners: average 64 of 100 over 1 sessions"');
  });
});
