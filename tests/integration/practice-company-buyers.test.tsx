/**
 * Company buyers in the Simulation room (lib/practice/company-buyers.ts) on PGlite with the scripted model: the
 * Buyers page and its actions (add with validation, edit, archive and restore, platform buyers on and off, never the
 * last buyer), account isolation, the start view's groups, a whole chat session with a company buyer ("buyer:<uuid>")
 * through the scorecard, and old platform sessions unaffected. No real API is called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { auditLog, practiceBuyers, practicePlatformBuyersOff, practiceSessions, sellerAccounts, users, type SellerAccount, type User } from "@/db/schema";
import type { Block, LlmRequest } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { scorecardInput } from "../helpers/practice";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, llm: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => {
    if (holder.access instanceof Error) throw holder.access;
    return holder.access;
  },
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("@/lib/practice/model", () => ({ practiceModel: () => holder.llm }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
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
const { ensureDraftVersion, saveDraftPlaybook } = await import("@/lib/agent/service");
const { defaultPlaybook } = await import("@/lib/agent/playbook");
const { startPracticeSession } = await import("@/lib/practice/service");
const { runPracticeTurn } = await import("@/lib/practice/buyer");
const { scorePracticeSession } = await import("@/lib/practice/judge");
const { buyerSystemPrompt } = await import("@/lib/practice/prompts");
const companyBuyers = await import("@/lib/practice/company-buyers");
const practiceActions = await import("@/app/app/[account]/practice/actions");
const buyerActions = await import("@/app/app/[account]/practice/buyers/actions");
const { default: PracticePage } = await import("@/app/app/[account]/practice/page");
const { default: BuyersPage } = await import("@/app/app/[account]/practice/buyers/page");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let account: SellerAccount;
let other: SellerAccount;

const say = (text: string): Block => ({ type: "text", text });
const buyerReply = (text: string) => () => ({ content: [say(text)], usage: { inputTokens: 900, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" });
const judge = (input: unknown) => () => ({
  content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input }] as Block[],
  usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5",
});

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
  [admin] = await db.insert(users).values({ clerkId: "cba", email: "admin@cb.test", firstName: "Ada", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "cbs", email: "seller@cb.test", firstName: "Sol", role: "user" }).returning();
  account = await mkAccount("Buyerco");
  other = await mkAccount("Elsewhereco");
  await saveDraftPlaybook(db, account.id, {
    ...defaultPlaybook("Buyerco", 500),
    fields: [
      { key: "team_size", label: "Team size", stage: "before_quote", hint: "Whole number" },
      { key: "current_tool", label: "What they use today", stage: "optional" },
    ],
  });
});
afterAll(async () => tdb.close());
beforeEach(() => { holder.llm = null; as(seller); });

function as(user: User, acc: SellerAccount = account) {
  holder.access = { account: acc, user, actingAs: user.role === "super_admin", role: user.role === "super_admin" ? "platform_admin" : "seller_admin" };
}
const form = (fields: Record<string, string | string[]>, acc: SellerAccount = account) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ slug: acc.slug, ...fields })) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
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
const render = async (P: unknown, sp: Record<string, string> = {}, acc: SellerAccount = account) =>
  renderToStaticMarkup(await (P as Page)({ params: Promise.resolve({ account: acc.slug }), searchParams: Promise.resolve(sp) }));

const BUYER_FIELDS = {
  name: "Lena", look: "violet_crop", title: "Already uses spreadsheets", description: "Show what the spreadsheet costs them.", difficulty: "medium", goodOutcome: "meeting", language: "",
  who: "You manage a team of twelve at a small agency.", situation: "Two people booked the same slot last week.", attitude: "Friendly but busy.",
  concernSurface: "You say the spreadsheet works well enough", concernWhen: "Raise it when a price comes up", concernHidden: "You fear the team will not switch", concernSettles: "A simple start for one team",
  practicalQuestion: "", "answer.team_size": "12 people", "answer.current_tool": "", plays: ["existing_solution", "value"],
};

/** Saves the Buyers form through its action; returns the redirect URL or the error state. */
async function save(fields: Record<string, string | string[]>, acc: SellerAccount = account) {
  try {
    return { state: await buyerActions.saveBuyerAction({ status: "idle" }, form(fields, acc)), url: null };
  } catch (e) {
    const url = (e as { url?: string }).url;
    if (!url) throw e;
    return { state: null, url };
  }
}

describe("the Buyers page and its actions", () => {
  let lenaId = "";

  it("adds a buyer by hand: errors come back with the values; saved, it is audited and listed", async () => {
    const bad = await save({ ...BUYER_FIELDS, name: "", concernHidden: "", "answer.team_size": "x".repeat(400) });
    expect(bad.state).toMatchObject({ status: "error", errors: { name: "required", concernHidden: "required", "answer.team_size": "too_long" }, values: { title: "Already uses spreadsheets" } });
    expect(await db.select().from(practiceBuyers).where(eq(practiceBuyers.accountId, account.id))).toHaveLength(0);
    const ok = await save(BUYER_FIELDS);
    const id = new URL(ok.url!, "http://x").searchParams.get("saved")!;
    expect(ok.url).toBe(`/app/${account.slug}/practice/buyers?saved=${id}`);
    lenaId = id;
    const [row] = await db.select().from(practiceBuyers).where(eq(practiceBuyers.id, id));
    expect(row).toMatchObject({
      accountId: account.id, name: "Lena", look: "violet_crop", title: "Already uses spreadsheets", difficulty: "medium", origin: "manual", status: "active", language: null,
      evidence: [], createdByUserId: seller.id,
      sheet: { answers: { team_size: "12 people" }, goodOutcome: "meeting", plays: ["existing_solution", "value"], concern: { surface: "You say the spreadsheet works well enough" } },
    });
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.accountId, account.id), eq(auditLog.action, "practice.buyer_created")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetId: id, actorUserId: seller.id });
    const page = await render(BuyersPage, { saved: id });
    expect(page).toContain('data-practice-view="buyers"');
    expect(page).toContain(`data-buyer-row="${id}"`);
    expect(page).toContain('data-buyer-saved=""');
    expect(page).toContain("Already uses spreadsheets");
    for (const p of ["ready", "price", "competitor", "partner", "not_now"]) expect(page).toContain(`data-platform-row="${p}" data-platform-on="on"`);
  });

  it("the add panel: a name and look from the pool, every playbook question with an input; the edit panel has the values", async () => {
    const add = await render(BuyersPage, { panel: "new" });
    expect(add).toContain('data-sidepanel=""');
    expect(add).toContain('data-buyer-form=""');
    expect(add).toMatch(/id="pb-name" maxLength="40" required="" aria-describedby="pb-name-hint" name="name" value="[A-Z][a-z]+"/);
    expect(add).toMatch(/name="look" checked="" value="[a-z]+_[a-z]+"/);
    expect(add).toContain('name="answer.team_size"');
    expect(add).toContain('name="answer.current_tool"');
    expect(add).toContain(">Team size</label>");
    const edit = await render(BuyersPage, { panel: "edit", buyer: lenaId });
    expect(edit).toContain("Edit Lena");
    expect(edit).toContain('value="12 people"');
    expect(edit).toContain('name="look" checked="" value="violet_crop"');
    expect(edit).toMatch(/name="plays" checked="" value="value"/);
    // Another account's buyer id opens no panel.
    as(seller, other);
    expect(await render(BuyersPage, { panel: "edit", buyer: lenaId }, other)).not.toContain('data-buyer-form=""');
  });

  it("edits keep answers to questions the form did not show; another account cannot edit, archive or start it", async () => {
    await db.update(practiceBuyers).set({ sheet: { ...(await db.select().from(practiceBuyers).where(eq(practiceBuyers.id, lenaId)))[0].sheet, answers: { team_size: "12 people", removed_q: "kept" } } }).where(eq(practiceBuyers.id, lenaId));
    const ok = await save({ ...BUYER_FIELDS, buyerId: lenaId, title: "Happy with spreadsheets", "answer.team_size": "14 people" });
    expect(ok.url).toContain(`saved=${lenaId}`);
    const [row] = await db.select().from(practiceBuyers).where(eq(practiceBuyers.id, lenaId));
    expect(row.title).toBe("Happy with spreadsheets");
    expect(row.sheet.answers).toEqual({ removed_q: "kept", team_size: "14 people" });
    expect(await db.select().from(auditLog).where(and(eq(auditLog.accountId, account.id), eq(auditLog.action, "practice.buyer_updated")))).toHaveLength(1);

    as(seller, other);
    const foreign = await save({ ...BUYER_FIELDS, buyerId: lenaId, title: "Hijacked" }, other);
    expect(foreign.state).toMatchObject({ status: "error", formError: "not_found" });
    expect(await redirected(buyerActions.setBuyerStatusAction(form({ buyerId: lenaId, status: "archived" }, other)))).toContain("error=not_found");
    expect((await db.select().from(practiceBuyers).where(eq(practiceBuyers.id, lenaId)))[0]).toMatchObject({ title: "Happy with spreadsheets", status: "active" });
    expect(await companyBuyers.resolveSessionBuyer(db, other.id, `buyer:${lenaId}`)).toBeNull();
    expect(await startPracticeSession(db, other.id, seller.id, { personaId: `buyer:${lenaId}`, language: "en" })).toEqual({ ok: false, reason: "unknown_persona" });
    expect(await companyBuyers.listCompanyBuyers(db, other.id)).toEqual([]);
  });

  it("the start view: \"Your buyers\" first (picked by default), then the platform buyers; a link to the Buyers page", async () => {
    const start = await render(PracticePage);
    expect(start).toContain('data-practice-group="company"');
    expect(start).toContain('data-practice-group="platform"');
    expect(start.indexOf(`data-persona="buyer:${lenaId}"`)).toBeLessThan(start.indexOf('data-persona="ready"'));
    expect(start).toContain(`name="persona" checked="" value="buyer:${lenaId}"`);
    expect(start).not.toContain('name="persona" checked="" value="ready"');
    expect(start).toContain('<label class="sas-pcard sas-buyer--violet_crop"');
    expect(start).toContain('<span class="sas-pcard__name">Lena</span>');
    expect(start).toContain(`href="/app/${account.slug}/practice/buyers"`);
  });

  it("archive hides a buyer from the picker (and a session cannot start with it); restore brings it back", async () => {
    expect(await redirected(buyerActions.setBuyerStatusAction(form({ buyerId: lenaId, status: "archived" })))).toBe(`/app/${account.slug}/practice/buyers`);
    expect(await render(PracticePage)).not.toContain(`buyer:${lenaId}`);
    expect(await render(PracticePage)).not.toContain('data-practice-group="company"');
    expect(await render(BuyersPage)).toContain('data-buyers-archived=""');
    expect(await startPracticeSession(db, account.id, seller.id, { personaId: `buyer:${lenaId}`, language: "en" })).toEqual({ ok: false, reason: "unknown_persona" });
    expect(await redirected(buyerActions.setBuyerStatusAction(form({ buyerId: lenaId, status: "active" })))).toBe(`/app/${account.slug}/practice/buyers`);
    expect(await render(PracticePage)).toContain(`buyer:${lenaId}`);
    const actions = (await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.accountId, account.id))).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["practice.buyer_archived", "practice.buyer_restored"]));
  });

  it("platform buyers switch off (hidden from the picker, refused at start); the last available buyer stays", async () => {
    // Account "other" has no company buyers: four go off, the fifth is refused.
    as(seller, other);
    for (const p of ["ready", "price", "competitor", "partner"]) {
      expect(await redirected(buyerActions.setPlatformBuyerAction(form({ personaId: p }, other)))).toBe(`/app/${other.slug}/practice/buyers`);
    }
    expect(await redirected(buyerActions.setPlatformBuyerAction(form({ personaId: "not_now" }, other)))).toContain("error=last_buyer");
    expect(await db.select().from(practicePlatformBuyersOff).where(eq(practicePlatformBuyersOff.accountId, other.id))).toHaveLength(4);
    const start = await render(PracticePage, {}, other);
    expect(start.match(/<label class="sas-pcard /g)).toHaveLength(1);
    expect(start).toContain('name="persona" checked="" value="not_now"');
    expect(await startPracticeSession(db, other.id, seller.id, { personaId: "price", language: "en" })).toEqual({ ok: false, reason: "unknown_persona" });
    expect(await render(BuyersPage, { error: "last_buyer" }, other)).toContain('data-buyers-error="last_buyer"');
    expect(await render(BuyersPage, {}, other)).toContain('data-platform-row="price" data-platform-on="off"');
    // On again (the switch posts on=on).
    expect(await redirected(buyerActions.setPlatformBuyerAction(form({ personaId: "price", on: "on" }, other)))).toBe(`/app/${other.slug}/practice/buyers`);
    expect(await companyBuyers.availableBuyers(db, other.id)).toMatchObject({ company: [], platform: [{ id: "price" }, { id: "not_now" }] });
    const changes = await db.select().from(auditLog).where(and(eq(auditLog.accountId, other.id), eq(auditLog.action, "practice.platform_buyer_changed")));
    expect(changes).toHaveLength(5);

    // With a company buyer, every platform buyer can go off; then that buyer cannot be archived.
    as(seller);
    for (const p of ["ready", "price", "competitor", "partner", "not_now"]) await redirected(buyerActions.setPlatformBuyerAction(form({ personaId: p })));
    expect(await companyBuyers.availableBuyers(db, account.id)).toMatchObject({ platform: [] });
    expect(await redirected(buyerActions.setBuyerStatusAction(form({ buyerId: lenaId, status: "archived" })))).toContain("error=last_buyer");
    const start2 = await render(PracticePage);
    expect(start2).not.toContain('data-practice-group="platform"');
    expect(start2.match(/<label class="sas-pcard /g)).toHaveLength(1);
    for (const p of ["ready", "price", "competitor", "partner", "not_now"]) await redirected(buyerActions.setPlatformBuyerAction(form({ personaId: p, on: "on" })));
  });

  it("the room's switch: off, the Buyers page and its actions are 404 for everyone", async () => {
    const off = { ...account, practiceRoomOff: true };
    holder.access = { account: off, user: admin, actingAs: true, role: "platform_admin" };
    await expect(render(BuyersPage)).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(buyerActions.saveBuyerAction({ status: "idle" }, form(BUYER_FIELDS))).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(buyerActions.setPlatformBuyerAction(form({ personaId: "ready" }))).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(buyerActions.setBuyerStatusAction(form({ buyerId: lenaId, status: "archived" }))).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a whole chat session with a company buyer: buyer:<uuid>, its prompt, the scorecard and every view", async () => {
    const url = await redirected(practiceActions.startPracticeAction(form({ persona: `buyer:${lenaId}`, language: "en" })));
    const sessionId = new URL(url, "http://x").searchParams.get("s")!;
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId));
    expect(row).toMatchObject({ personaId: `buyer:${lenaId}`, userId: seller.id, status: "open" });
    expect(row.persona).toMatchObject({ templateId: "company", buyerId: lenaId, name: "Lena", look: "violet_crop", title: "Happy with spreadsheets" });
    expect(row.persona.facts).toEqual([{ label: "Team size", value: "14 people", hint: "Whole number" }, { label: "What they use today", value: null }]);
    // The voice profile reads the same snapshot.
    expect(buyerSystemPrompt(row.persona, "call")).toContain("- Team size: 14 people\n");

    holder.llm = new ScriptedLlm([buyerReply("Hi. What is this about?"), buyerReply("We use a spreadsheet and it works."), judge(scorecardInput({ questions_covered: ["Team size"] }))]);
    await redirected(practiceActions.sendPracticeMessageAction(form({ sessionId, text: "Hi Lena, this is Sol from Buyerco." })));
    await redirected(practiceActions.sendPracticeMessageAction(form({ sessionId, text: "How do you plan the team today?" })));
    const req = (holder.llm as InstanceType<typeof ScriptedLlm>).requests[1] as LlmRequest;
    expect(req.system[0]).toContain("Your name is Lena. You manage a team of twelve at a small agency. Two people booked the same slot last week.");
    expect(req.system[0]).toContain("- Team size: 14 people");
    expect(await redirected(practiceActions.scorePracticeAction(form({ sessionId })))).toMatch(/#scorecard$/);
    const judgeReq = (holder.llm as InstanceType<typeof ScriptedLlm>).requests[2] as LlmRequest;
    expect(JSON.stringify(judgeReq.messages)).toContain("Buyer: Lena, Happy with spreadsheets (medium).");

    const view = await render(PracticePage, { s: sessionId });
    expect(view).toContain('<h2 id="practice-chat-h" class="sas-heading">Lena · Happy with spreadsheets</h2>');
    expect(view).toContain('class="sas-panel sas-pthread sas-buyer--violet_crop"');
    expect(view).toMatch(/data-practice-head=""><svg width="48" height="48"[^>]*data-buyer-avatar="violet_crop"/);
    expect(view).toMatch(/sas-msg--buyer"><div class="sas-msg__meta"><span class="sas-msg__who">Lena<\/span>/);
    expect(view).toMatch(/data-practice-card-buyer=""><svg width="32" height="32"[^>]*data-buyer-avatar="violet_crop"[\s\S]*?<span>Lena, Happy with spreadsheets<\/span>/);
    const list = await render(PracticePage);
    expect(list).toMatch(/data-practice-buyer="violet_crop"><svg width="28"/);
    expect(list).toContain('<strong>Lena</strong><span class="sas-pwho__type">Happy with spreadsheets</span>');
    // Practise again: the same company buyer.
    const again = new URL(await redirected(practiceActions.practiseAgainAction(form({ sessionId }))), "http://x").searchParams.get("s")!;
    expect((await db.select().from(practiceSessions).where(eq(practiceSessions.id, again)))[0].personaId).toBe(`buyer:${lenaId}`);
  });

  it("an archived buyer's past session still shows its name and face; a platform session is as before", async () => {
    const s = await startPracticeSession(db, account.id, seller.id, { personaId: `buyer:${lenaId}`, language: "en" });
    const p = await startPracticeSession(db, account.id, seller.id, { personaId: "price", language: "en" });
    if (!s.ok || !p.ok) throw new Error("not started");
    await db.update(practiceBuyers).set({ status: "archived" }).where(eq(practiceBuyers.id, lenaId));
    const view = await render(PracticePage, { s: s.sessionId });
    expect(view).toContain("Lena · Happy with spreadsheets");
    expect(view).toContain("sas-buyer--violet_crop");
    const plat = await render(PracticePage, { s: p.sessionId });
    expect(plat).toContain("Daniel · Says it is too expensive");
    expect(plat).toContain('class="sas-panel sas-pthread sas-buyer--price"');
    const [prow] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, p.sessionId));
    expect(prow.personaId).toBe("price");
    expect(prow.persona.templateId).toBe("price");
    expect(prow.persona).not.toHaveProperty("look");
    await db.update(practiceBuyers).set({ status: "active" }).where(eq(practiceBuyers.id, lenaId));
  });

  it("a buyer written for one language starts only in that language", async () => {
    const ok = await save({ ...BUYER_FIELDS, name: "Omar", language: "he" });
    const id = new URL(ok.url!, "http://x").searchParams.get("saved")!;
    expect(await startPracticeSession(db, account.id, seller.id, { personaId: `buyer:${id}`, language: "en" })).toEqual({ ok: false, reason: "buyer_language" });
    expect(await redirected(practiceActions.startPracticeAction(form({ persona: `buyer:${id}`, language: "en" })))).toContain("error=buyer_language");
    expect(await render(PracticePage, { error: "buyer_language" })).toContain('data-practice-error="buyer_language"');
    expect((await startPracticeSession(db, account.id, seller.id, { personaId: `buyer:${id}`, language: "he" })).ok).toBe(true);
    expect(await render(PracticePage)).toContain("(Hebrew only)");
  });

  it("scoring a company session with the scripted model directly (service level)", async () => {
    const s = await startPracticeSession(db, account.id, admin.id, { personaId: `buyer:${lenaId}`, language: "en" });
    if (!s.ok) throw new Error("not started");
    const llm = new ScriptedLlm([buyerReply("Hello."), buyerReply("Maybe."), judge(scorecardInput({ questions_covered: [] }))]);
    await runPracticeTurn(db, llm, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "Hello" });
    await runPracticeTurn(db, llm, { accountId: account.id, conversationId: s.conversationId, userId: admin.id, text: "How many people plan?" });
    expect(await scorePracticeSession(db, llm, { accountId: account.id, sessionId: s.sessionId })).toMatchObject({ status: "scored" });
  });
});
