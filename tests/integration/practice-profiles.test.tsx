/**
 * Simulation room P2 on PGlite with the scripted model (ScriptedLlm), no real API: the "Customers and objections" page
 * and its actions (customer profiles added, edited, archived and restored with validation and audit rows; objection
 * notes and switches, never the last one off), account isolation, the room's switch, the start view's Customer row
 * and coverage, sessions with a company profile (language, notes applied, switched-off entries out, stored sessions
 * untouched) and a whole chat session with a company profile, scored, the profile on the scorecard.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { and, eq } from "drizzle-orm";
import { agentVersions, auditLog, practiceObjectionNotes, practiceProfiles, practiceSessions, sellerAccounts, users, type SellerAccount, type User } from "@/db/schema";
import { isRecipe, type PracticeRecipe } from "@/lib/practice/types";
import type { Block } from "@/lib/agent/llm";
import { createTestDb, type TestDb } from "../helpers/db";
import { scorecardInputV2 } from "../helpers/practice";
import { asVersion1 } from "../helpers/practice-v1";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, llm: null as unknown }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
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
const { ensureDraftVersion } = await import("@/lib/agent/service");
const { startPracticeSession } = await import("@/lib/practice/service");
const { runPracticeTurn } = await import("@/lib/practice/buyer");
const { scorePracticeSession } = await import("@/lib/practice/judge");
const { companyKey, OBJECTION_SHEETS } = await import("@/lib/practice/objections");
const { getProfile, listProfiles, profilesForSession, saveObjectionNote } = await import("@/lib/practice/profiles");
const roomActions = await import("@/app/app/[account]/practice/actions");
const setupActions = await import("@/app/app/[account]/practice/setup/actions");
const { default: PracticePage } = await import("@/app/app/[account]/practice/page");
const { default: SetupPage } = await import("@/app/app/[account]/practice/setup/page");

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let admin: User;
let seller: User;
let account: SellerAccount;
let other: SellerAccount;

const say = (text: string): Block => ({ type: "text", text });
const buyer = (text: string) => () => ({ content: [say(text)], usage: { inputTokens: 1000, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5" });
const judge = (input: unknown) => () => ({
  content: [{ type: "tool_use", id: "tu1", name: "submit_scorecard", input }] as Block[],
  usage: { inputTokens: 3000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: "claude-sonnet-5-5",
});

const OBJ_EXPENSIVE = "It is too expensive for a clinic our size.";
const OBJ_FINE = "We are fine with paper";

const mkAccount = async (name: string) => {
  const p = parseCreateAccount({ tradeName: name, market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "USD", plan: "pilot", monthlySpendCap: "1000", ownerName: "O", ownerEmail: `${name}@x.test` });
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  const id = (await createAccount(db, { userId: admin.id, actingAs: false }, p.value)).account.id;
  const draft = await ensureDraftVersion(db, id);
  await db.update(agentVersions).set({
    playbook: { ...draft.playbook, objections: [{ objection: OBJ_EXPENSIVE, answer: "Tie the price to the bookings it saves." }, { objection: OBJ_FINE, answer: "" }] },
  }).where(eq(agentVersions.id, draft.id));
  return (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id)))[0];
};

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [admin] = await db.insert(users).values({ clerkId: "qa", email: "admin@q.test", firstName: "Ada", role: "super_admin" }).returning();
  [seller] = await db.insert(users).values({ clerkId: "qs", email: "seller@q.test", firstName: "Sol", role: "user" }).returning();
  account = await mkAccount("Profileco");
  other = await mkAccount("Otherprofileco");
});
afterAll(async () => tdb.close());

const as = (user: User, acc: SellerAccount = account) => {
  holder.access = { account: acc, user, actingAs: user.role === "super_admin", role: user.role === "super_admin" ? "platform_admin" : "seller_admin" };
};
const form = (fields: Record<string, string>, acc: SellerAccount = account) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ slug: acc.slug, ...fields })) f.set(k, v);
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
const render = async (page: unknown, sp: Record<string, string> = {}, acc: SellerAccount = account) =>
  renderToStaticMarkup(await (page as Page)({ params: Promise.resolve({ account: acc.slug }), searchParams: Promise.resolve(sp) }));
const IDLE = { status: "idle" as const };
const profileForm = (over: Record<string, string> = {}) => form({
  title: "Small clinic, owner decides", who: "You run a two-room physiotherapy clinic. You decide alone.",
  situation: "Bookings live in a paper diary.", readiness: "ready", goodOutcome: "order", language: "", "answer.business_type": "Physiotherapy clinic", ...over,
});
const audits = (action: string, acc: SellerAccount = account) => db.select().from(auditLog).where(and(eq(auditLog.accountId, acc.id), eq(auditLog.action, action)));

let clinicId = "";
let hebrewId = "";

describe("customer profiles on the page", () => {
  it("the page renders for a member: the empty list, the add link, the catalogue (playbook's first) and the links from the room", async () => {
    as(seller);
    const html = await render(SetupPage);
    expect(html).toContain('data-practice-view="setup"');
    expect(html).toContain("<h1 class=\"sas-title\">Customers and objections</h1>");
    expect(html).toContain("data-profiles-empty");
    expect(html).toContain("data-profile-add");
    const keys = [...html.matchAll(/data-objection-row="([^"]+)"/g)].map((m) => m[1]);
    expect(keys).toHaveLength(13);
    expect(keys.slice(0, 3)).toEqual([companyKey(OBJ_EXPENSIVE), companyKey(OBJ_FINE), "play:too_expensive"]);
    // A note field's placeholder is the reason that applies today.
    expect(html).toContain(`placeholder="${OBJECTION_SHEETS.proof.behind.join(" / ").replace(/'/g, "&#x27;")}"`);
    expect(html).toContain('placeholder="you are not yet convinced this is worth it for your own situation"');
    const room = await render(PracticePage);
    expect(room).toContain(`href="/app/${account.slug}/practice/setup" data-practice-setup-head=""`);
    expect(room).toContain(`href="/app/${account.slug}/practice/setup" data-practice-setup-link=""`);
  });

  it("the add form opens in a side panel with one input per playbook question", async () => {
    as(seller);
    const html = await render(SetupPage, { panel: "new" });
    expect(html).toContain("data-profile-form");
    expect(html).toContain('name="answer.business_type"');
    expect(html).toContain('name="answer.sites"');
    expect(html).not.toContain('name="answer.decision_maker"');
  });

  it("validation: errors come back field by field with the values; nothing stored, nothing audited", async () => {
    as(seller);
    const r = await setupActions.saveProfileAction(IDLE, profileForm({ title: "", who: "x".repeat(601), readiness: "eager", language: "fr", "answer.sites": "9".repeat(301) }));
    expect(r).toMatchObject({ status: "error", attempt: 1, errors: { title: "required", who: "too_long", readiness: "invalid", language: "invalid", "answer.sites": "too_long" } });
    expect(r.status === "error" && r.values.situation).toBe("Bookings live in a paper diary.");
    expect(await listProfiles(db, account.id)).toEqual([]);
    expect(await audits("practice.profile_created")).toEqual([]);
  });

  it("add, edit (answers to questions not shown are kept), archive and restore: stored, scoped and audited", async () => {
    as(seller);
    const url = await redirected(setupActions.saveProfileAction(IDLE, profileForm()));
    clinicId = new URL(url, "http://x").searchParams.get("saved")!;
    expect(url).toBe(`/app/${account.slug}/practice/setup?saved=${clinicId}`);
    const row = await getProfile(db, account.id, clinicId);
    expect(row).toMatchObject({
      accountId: account.id, title: "Small clinic, owner decides", readiness: "ready", goodOutcome: "order", language: null, origin: "manual",
      evidence: [], status: "active", createdByUserId: seller.id, answers: { business_type: "Physiotherapy clinic" },
    });
    expect((await audits("practice.profile_created"))[0]).toMatchObject({ actorUserId: seller.id, targetType: "practice_profile", targetId: clinicId, details: { title: "Small clinic, owner decides", origin: "manual" } });
    // An answer to a question the playbook no longer shows survives an edit.
    await db.update(practiceProfiles).set({ answers: { business_type: "Physiotherapy clinic", retired_q: "kept" } }).where(eq(practiceProfiles.id, clinicId));
    await redirected(setupActions.saveProfileAction(IDLE, profileForm({ profileId: clinicId, "answer.business_type": "", "answer.sites": "1", readiness: "considering" })));
    expect(await getProfile(db, account.id, clinicId)).toMatchObject({ readiness: "considering", answers: { sites: "1", retired_q: "kept" } });
    expect(await audits("practice.profile_updated")).toHaveLength(1);
    // A Hebrew-only profile.
    hebrewId = new URL(await redirected(setupActions.saveProfileAction(IDLE, profileForm({ title: "מרפאה קטנה", language: "he" }))), "http://x").searchParams.get("saved")!;
    // Archive and restore.
    expect(await redirected(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "archived" })))).toBe(`/app/${account.slug}/practice/setup`);
    expect((await getProfile(db, account.id, clinicId))!.status).toBe("archived");
    const listed = await render(SetupPage);
    expect(listed).toContain("data-profiles-archived");
    expect(listed).toMatch(new RegExp(`data-profile-row="${clinicId}" data-profile-status="archived"`));
    await redirected(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "active" })));
    expect((await getProfile(db, account.id, clinicId))!.status).toBe("active");
    expect((await audits("practice.profile_archived")).map((a) => a.targetId)).toEqual([clinicId]);
    expect((await audits("practice.profile_restored")).map((a) => a.targetId)).toEqual([clinicId]);
    const page = await render(SetupPage, { saved: clinicId });
    expect(page).toContain("data-profile-saved");
    expect(page).toContain('data-profile-readiness="considering"');
    expect(page).toContain("Hebrew only");
    expect(await render(SetupPage, { panel: "edit", profile: clinicId })).toContain('value="1"');
  });

  it("account isolation: another account's profile cannot be read, edited or archived; lists are per account", async () => {
    as(seller, other);
    const r = await setupActions.saveProfileAction(IDLE, profileForm({ profileId: clinicId }));
    expect(r).toMatchObject({ status: "error", formError: "not_found" });
    expect(await redirected(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "archived" }, other)))).toContain("error=not_found");
    expect((await getProfile(db, account.id, clinicId))!.status).toBe("active");
    expect(await getProfile(db, other.id, clinicId)).toBeNull();
    expect(await listProfiles(db, other.id)).toEqual([]);
    expect(await render(SetupPage, { panel: "edit", profile: clinicId }, other)).not.toContain("data-profile-form");
  });

  it("the room's switch: off, the page and every action are refused (super admins too)", async () => {
    const off = { ...account, practiceRoomOff: true };
    for (const user of [seller, admin]) {
      holder.access = { account: off, user, actingAs: false, role: "seller_admin" };
      await expect(render(SetupPage)).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(setupActions.saveProfileAction(IDLE, profileForm())).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "archived" }))).rejects.toThrow("NEXT_NOT_FOUND");
      await expect(setupActions.saveObjectionNoteAction(form({ key: "play:proof", enabled: "on" }))).rejects.toThrow("NEXT_NOT_FOUND");
    }
  });
});

describe("objection notes and switches", () => {
  it("a note and a switch: saved, shown and audited; too long and unknown keys refused", async () => {
    as(seller);
    const fine = companyKey(OBJ_FINE);
    const url = await redirected(setupActions.saveObjectionNoteAction(form({ key: fine, behind: " you are worried your staff will not use it ", enabled: "on" })));
    expect(url).toBe(`/app/${account.slug}/practice/setup?noted=1&entry=${encodeURIComponent(fine)}#objection-pb-${fine.slice(3)}`);
    const [note] = await db.select().from(practiceObjectionNotes).where(and(eq(practiceObjectionNotes.accountId, account.id), eq(practiceObjectionNotes.objectionKey, fine)));
    expect(note).toMatchObject({ behind: "you are worried your staff will not use it", enabled: true });
    expect((await audits("practice.objection_note_changed"))[0]).toMatchObject({ targetType: "practice_objection", targetId: fine, details: { enabled: true, note: true, noteChanged: true, switched: false } });
    // Saving the same again changes nothing and writes no audit row.
    await redirected(setupActions.saveObjectionNoteAction(form({ key: fine, behind: "you are worried your staff will not use it", enabled: "on" })));
    expect(await audits("practice.objection_note_changed")).toHaveLength(1);
    // Off (no "enabled" field: the switch unticked).
    await redirected(setupActions.saveObjectionNoteAction(form({ key: "play:proof", behind: "" })));
    expect(await audits("practice.objection_note_changed")).toHaveLength(2);
    const html = await render(SetupPage, { noted: "1", entry: fine });
    expect(html).toContain('data-objection-row="play:proof" data-objection-on="off"');
    expect(html).toContain('value="you are worried your staff will not use it"');
    expect(html).toContain("data-objection-saved");
    expect(await redirected(setupActions.saveObjectionNoteAction(form({ key: fine, behind: "x".repeat(201), enabled: "on" })))).toContain("error=note_too_long");
    expect(await render(SetupPage, { error: "note_too_long", entry: fine })).toContain('data-objection-error="note_too_long"');
    expect(await redirected(setupActions.saveObjectionNoteAction(form({ key: "play:nope", enabled: "on" })))).toContain("error=not_found");
    // The other account's notes are its own (an unchanged default writes nothing).
    as(seller, other);
    expect(await redirected(setupActions.saveObjectionNoteAction(form({ key: fine, enabled: "on" }, other)))).toContain(`/app/${other.slug}/practice/setup?noted=1`);
    expect(await db.select().from(practiceObjectionNotes).where(eq(practiceObjectionNotes.accountId, other.id))).toEqual([]);
    expect((await db.select().from(practiceObjectionNotes).where(and(eq(practiceObjectionNotes.accountId, account.id), eq(practiceObjectionNotes.objectionKey, fine))))[0].behind).toBe("you are worried your staff will not use it");
  });

  it("at least one catalogue entry stays on", async () => {
    const actor = { userId: seller.id, actingAs: false };
    const keys = [companyKey(OBJ_EXPENSIVE), companyKey(OBJ_FINE), ...Object.keys(OBJECTION_SHEETS).map((k) => `play:${k}`)];
    for (const key of keys.slice(0, -1)) expect(await saveObjectionNote(db, actor, other.id, { key, behind: null, enabled: false })).toEqual({ ok: true });
    expect(await saveObjectionNote(db, actor, other.id, { key: keys.at(-1)!, behind: null, enabled: false })).toEqual({ ok: false, reason: "last_objection" });
    as(seller, other);
    expect(await redirected(setupActions.saveObjectionNoteAction(form({ key: keys.at(-1)! }, other)))).toContain("error=last_objection");
    // A session on that account draws from the one entry left.
    const s = await startPracticeSession(db, other.id, seller.id, { language: "en", choice: { difficulty: "medium" } });
    if (!s.ok) throw new Error(s.reason);
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect((row.persona as PracticeRecipe).objections.pool.map((e) => e.key)).toEqual([keys.at(-1)]);
  });
});

describe("sessions with company profiles and notes", () => {
  it("the Customer row lists the active profiles (one written for a language shows only with it) and the generic one; Your practice has By customer", async () => {
    as(seller);
    const html = await render(PracticePage);
    const part = html.slice(html.indexOf('data-practice-part="customer"'), html.indexOf('data-practice-part="objections"'));
    expect(part).toContain(`data-practice-profile="${clinicId}"`);
    expect(part).toContain(`data-practice-profile="${hebrewId}" data-profile-lang="he"`);
    expect(part).toContain("Hebrew only");
    expect(part).toContain('data-practice-profile="generic"');
    // Each Customer radio names its title for the summary strip (not the "only" note).
    expect(part).toContain(`data-summary="Small clinic, owner decides" name="profile" value="${clinicId}"`);
    expect(part).toContain('data-summary="A small business, the owner decides" name="profile" value="generic"');
    expect(part).toContain("data-practice-setup-link");
    expect(part).toContain("option[value=he]:checked) [data-profile-lang]:not([data-profile-lang=he]){display:none}");
    // The checklist leaves out the switched-off entry.
    expect(html).not.toContain('data-practice-objection="play:proof"');
    expect(html).toContain('data-practice-objection="play:not_now"');
    // The "Customers and objections" link is in the header on all three tabs.
    expect(html).toContain("data-practice-setup-head");
    const progress = await render(PracticePage, { tab: "progress" });
    expect(progress).toContain("data-practice-setup-head");
    expect(await render(PracticePage, { tab: "sessions" })).toContain("data-practice-setup-head");
    // By customer: no scored session with a company profile yet, so only the generic one; the preview names a customer.
    const by = progress.slice(progress.indexOf('data-practice-by="customer"'), progress.indexOf('data-practice-by="objection"'));
    expect(by).toContain("By customer");
    expect(by).toContain('data-practice-row="generic"');
    expect(by).not.toContain(`data-practice-row="${clinicId}"`);
    expect(progress).toMatch(/data-practice-next-profile="[^"]+"/);
    // No customer block or line for an account without profiles of its own.
    as(seller, other);
    const plain = await render(PracticePage, { tab: "progress" }, other);
    expect(plain).toContain("data-practice-progress");
    expect(plain).not.toContain('data-practice-by="customer"');
    expect(plain).not.toContain("data-practice-next-profile");
  });

  it("language: a Hebrew-only profile is offered only for Hebrew sessions; choosing it for English is refused with a clear error", async () => {
    expect((await profilesForSession(db, account.id, "en")).map((p) => p.id)).toEqual([clinicId]);
    expect((await profilesForSession(db, account.id, "he")).map((p) => p.id)).toEqual([clinicId, hebrewId]);
    as(seller);
    const url = await redirected(roomActions.startPracticeAction(form({ language: "en", mode: "chat", profile: hebrewId })));
    expect(url).toBe(`/app/${account.slug}/practice?error=profile`);
    expect(await render(PracticePage, { error: "profile" })).toContain('data-practice-error="profile"');
    const he = new URL(await redirected(roomActions.startPracticeAction(form({ language: "he", mode: "chat", profile: hebrewId }))), "http://x").searchParams.get("s")!;
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, he));
    expect((row.persona as PracticeRecipe).profile).toMatchObject({ id: hebrewId, title: "מרפאה קטנה", origin: "manual" });
    // Another account's profile id is refused too.
    expect(await startPracticeSession(db, other.id, seller.id, { language: "en", choice: { profile: clinicId } })).toEqual({ ok: false, reason: "bad_profile" });
  });

  it("notes at start: a noted entry carries the note; a switched-off one is out; a stored session keeps its pool after a switch", async () => {
    const fine = companyKey(OBJ_FINE);
    const s = await startPracticeSession(db, account.id, seller.id, { language: "en", choice: { objections: { mode: "pick", keys: [fine, "play:proof", "play:not_now"] }, difficulty: "hard" } });
    if (!s.ok) throw new Error(s.reason);
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    const pool = (row.persona as PracticeRecipe).objections.pool;
    expect(pool.map((e) => e.key).sort()).toEqual([fine, "play:not_now"].sort());
    expect(pool.find((e) => e.key === fine)!.behind).toBe("you are worried your staff will not use it");
    // Switching not_now off afterwards: the stored session is untouched and still renders.
    await saveObjectionNote(db, { userId: seller.id, actingAs: false }, account.id, { key: "play:not_now", behind: null, enabled: false });
    const [same] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, s.sessionId));
    expect(same.persona).toEqual(row.persona);
    as(seller);
    expect(await render(PracticePage, { s: s.sessionId })).toContain('data-practice-view="session"');
    await saveObjectionNote(db, { userId: seller.id, actingAs: false }, account.id, { key: "play:not_now", behind: null, enabled: true });
  });

  it("a whole chat session with a company profile: the buyer prompt, scored, the profile on the scorecard; Practise again repeats it", async () => {
    as(seller);
    const url = await redirected(roomActions.startPracticeAction(form({ language: "en", mode: "chat", profile: clinicId, character: "priya", difficulty: "medium" })));
    const sessionId = new URL(url, "http://x").searchParams.get("s")!;
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, sessionId));
    expect(isRecipe(row.persona)).toBe(true);
    const recipe = row.persona as PracticeRecipe;
    expect(recipe.profile).toMatchObject({ id: clinicId, title: "Small clinic, owner decides", readiness: "considering", goodOutcome: "order" });
    // The draft playbook's outcomes decide the goal.
    expect(["order", "meeting", "follow_up"]).toContain(recipe.goal);
    expect(recipe.profile.facts).toEqual([
      { key: "business_type", label: "Business type", value: null },
      { key: "sites", label: "Number of sites", value: "1", hint: "Whole number" },
    ]);
    const brief = await render(PracticePage, { s: sessionId });
    expect(brief).toContain("Customer: Small clinic, owner decides");
    const llm = new ScriptedLlm([buyer("Hello. What is this about?"), buyer("We have one site."), judge(scorecardInputV2({ questions_covered: ["Number of sites"] }))]);
    await runPracticeTurn(db, llm, { accountId: account.id, conversationId: row.conversationId, userId: seller.id, text: "Hi, it is Sol from Profileco." });
    await runPracticeTurn(db, llm, { accountId: account.id, conversationId: row.conversationId, userId: seller.id, text: "How many sites do you run?" });
    const system = (llm.requests[0] as { system: string[] }).system[0];
    expect(system).toContain("Your name is Priya. You are a woman. You run a two-room physiotherapy clinic. You decide alone. Bookings live in a paper diary.");
    expect(system).toContain("- Number of sites: 1\n");
    expect(system).toContain("- Business type: not written down; decide on a plausible answer");
    expect(system).toContain("You are interested but have not decided that you need this.");
    expect((await scorePracticeSession(db, llm, { accountId: account.id, sessionId })).status).toBe("scored");
    const card = await render(PracticePage, { s: sessionId });
    expect(card).toContain(`data-practice-reveal-profile="${clinicId}"`);
    expect(card).toContain("Customer: Small clinic, owner decides");
    expect(card).toContain("You run a two-room physiotherapy clinic. You decide alone. Bookings live in a paper diary.");
    // Your practice's By customer counts it.
    expect(await render(PracticePage, { tab: "progress" })).toMatch(new RegExp(`title="Small clinic, owner decides: average \\d+ of 100 over 1 sessions" data-practice-row="${clinicId}"`));
    // Practise again: the same customer; once archived, Autopilot picks instead.
    const again = new URL(await redirected(roomActions.practiseAgainAction(form({ sessionId }))), "http://x").searchParams.get("s")!;
    expect(((await db.select().from(practiceSessions).where(eq(practiceSessions.id, again)))[0].persona as PracticeRecipe).profile.id).toBe(clinicId);
    await redirected(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "archived" })));
    const fallback = new URL(await redirected(roomActions.practiseAgainAction(form({ sessionId }))), "http://x").searchParams.get("s")!;
    expect(((await db.select().from(practiceSessions).where(eq(practiceSessions.id, fallback)))[0].persona as PracticeRecipe).profile.id).not.toBe(clinicId);
    // The scored session still shows its customer after the archive.
    expect(await render(PracticePage, { s: sessionId })).toContain("You run a two-room physiotherapy clinic.");
    await redirected(setupActions.setProfileStatusAction(form({ profileId: clinicId, status: "active" })));
  });

  it("version 1 and earlier version 2 sessions are unaffected", async () => {
    const v1 = await startPracticeSession(db, account.id, seller.id, { language: "en" });
    if (!v1.ok) throw new Error(v1.reason);
    await asVersion1(db, v1.sessionId, "price");
    as(seller);
    const html = await render(PracticePage, { s: v1.sessionId });
    expect(html).toContain('data-practice-view="session"');
    expect(html).not.toContain("data-practice-reveal-profile");
    // A version 2 snapshot stored before P2 (the generic profile) renders the same.
    const v2 = await startPracticeSession(db, account.id, seller.id, { language: "en", choice: { profile: "generic" } });
    if (!v2.ok) throw new Error(v2.reason);
    const [row] = await db.select().from(practiceSessions).where(eq(practiceSessions.id, v2.sessionId));
    expect((row.persona as PracticeRecipe).profile).toMatchObject({ id: "generic", origin: "generic" });
    expect(await render(PracticePage, { s: v2.sessionId })).toContain("Customer: A small business, the owner decides");
  });
});
