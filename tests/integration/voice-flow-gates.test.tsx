/**
 * Calls never run a conversation flow they cannot run (lib/voice/flow-gate.ts), on PGlite with the FREE scripted model
 * only (no paid call, no model call at all):
 *  A. Settings › Voice: turning buyer calls ON is refused while the LIVE version stores such a flow (typed refusal,
 *     nothing written, no audit; the page says why and links to the flow); OFF always allowed; no flow, or a flow
 *     calls can run: as before.
 *  B. The buyer call gate refuses on the version the call runs on (the conversation's own; the live one for a chat not
 *     started yet), the chat page shows the reason to staff only; the test lab's Start call refuses with the sentence
 *     before creating anything, and starts as before on a flow calls can run.
 *  C. A playbook question moved out of its usual step (lib/voice/flow-gate.ts movedQuestionsOf: Make live's definition,
 *     lib/agent/step-content.ts movedFields): refused at the calls switch, the Settings › Voice alert, the buyer gate
 *     and the test lab's Start call, with the same sentence Make live gives; a `step` that is the default home or an id
 *     the flow does not have is not a move (allowed, as at Make live); a field with a `step` the gates cannot read is
 *     refused (fails closed, where Make live fails open); a playbook without one starts as today.
 *  D. A playbook question marked "Must have" (lib/voice/flow-gate.ts mustHaveQuestionsOf: Make live's definition,
 *     lib/agent/service.ts mustHaveQuestions): refused at the calls switch (no write, no audit), the Settings › Voice
 *     alert, the buyer gate (live and pinned version; the chat page as for any flow refusal) and the test lab's Start
 *     call (draft and chosen version), with Voice's sentence; the gates refuse exactly when Make live does.
 * Every version in these tests stores its flow by writing the version's playbook directly (no UI writes one yet).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { and, eq } from "drizzle-orm";
import { accountMembers, agentVersions, auditLog, conversations, leads, sellerAccounts, users, voiceSessions, type SellerAccount, type User } from "@/db/schema";
import type { ContactHours } from "@/db/schema";
import { SALES_STAGE_IDS } from "@/lib/sales-core/stages";
import { createTestDb, type TestDb } from "../helpers/db";
import { seedCatalog, seedPricing } from "../helpers/pricing";

const holder = vi.hoisted(() => ({ db: null as unknown, access: null as unknown, clerkId: null as string | null }));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: holder.clerkId }),
  currentUser: async () => { throw new Error("no Clerk API call in tests"); },
}));
vi.mock("@/db", () => ({ get db() { return holder.db; } }));
vi.mock("@anthropic-ai/sdk", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account", () => ({
  get appDb() { return holder.db; },
  requireAccount: async () => holder.access,
  actorOf: (a: { user: { id: string }; actingAs: boolean }) => ({ userId: a.user.id, actingAs: a.actingAs }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "app.example.com" }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { url }); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const { parseCreateAccount } = await import("@/lib/accounts/rules");
const { createAccount } = await import("@/lib/accounts/service");
const { ensureDraftVersion, makeLiveCallsProblem, publishDraftVersion } = await import("@/lib/agent/service");
const { createSimulatedBuyer, startSimulatorConversation, resolveChatLink } = await import("@/lib/simulator/service");
const { buyerVoiceGate, buyerVoiceState, setVoiceBuyerCalls, startBuyerVoiceCall, SHOWN_BLOCKS } = await import("@/lib/voice/buyer");
const { callRunsFlow } = await import("@/lib/voice/flow-support");
const { versionFlowFacts } = await import("@/lib/voice/flow-gate");
const { resolveRecordingSettings } = await import("@/lib/voice/recording-settings");
const { saveVoiceBuyerCallsAction } = await import("@/app/app/[account]/settings/voice-actions");
const { VoiceSection } = await import("@/app/app/[account]/settings/voice");
const { endMyVoiceCallAction, startVoiceCallAction } = await import("@/app/app/[account]/setup/test-lab/voice-actions");
const messagesRoute = await import("@/app/chat/[token]/messages/route");
const { barView } = await import("@/lib/voice/client/view");
const { INITIAL_SNAPSHOT, voiceReducer } = await import("@/lib/voice/client/state");
const { t } = await import("@/lib/i18n");

const SCRIPTED = { VOICE_REALTIME: "scripted" };
const NOW = new Date("2026-11-19T09:00:00Z");
const ALWAYS: ContactHours = Array.from({ length: 7 }, () => ({ on: true, from: "00:00", to: "23:59" }));

const steps = () => SALES_STAGE_IDS.map((id) => ({ id, kind: id }));
/** A flow calls cannot run: a later step kind. */
const BAD = { v: 1, steps: [...steps(), { id: "book_meeting", kind: "book_meeting" }] };
const BAD_SENTENCE = 'Calls cannot run the step "Book a meeting" yet.';
/** A flow with three problems: BAD's, plus two more later step kinds. */
const BAD3 = { v: 1, steps: [...BAD.steps, { id: "present", kind: "present" }, { id: "qualify", kind: "qualify" }] };
/** A flow calls can run: Recommend off. */
const OK = { v: 1, steps: steps().map((s) => (s.id === "recommend" ? { ...s, on: false } : s)) };

let tdb: Awaited<ReturnType<typeof createTestDb>>;
let db: TestDb;
let owner: User;
let admin: User;
let account: SellerAccount;

const setAccount = (o: Partial<SellerAccount>) => db.update(sellerAccounts).set(o).where(eq(sellerAccounts.id, account.id));
const liveVersion = async () => (await db.select().from(agentVersions).where(and(eq(agentVersions.accountId, account.id), eq(agentVersions.status, "live"))))[0];
/** Stores `flow` on a version's playbook (undefined: removes it). */
async function setFlow(versionId: string, flow: unknown) {
  const [v] = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
  const playbook = { ...(v.playbook as Record<string, unknown>) };
  if (flow === undefined) delete playbook.flow;
  else playbook.flow = flow;
  await db.update(agentVersions).set({ playbook: playbook as never }).where(eq(agentVersions.id, versionId));
}
/**
 * Adds a playbook question with home `step` (raw JSON; `extra` overrides its keys, an undefined value drops one), or
 * removes the added question again (undefined).
 */
async function setMovedQuestion(versionId: string, step: string | undefined, extra: Record<string, unknown> = {}) {
  const [v] = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
  const playbook = { ...(v.playbook as Record<string, unknown>) };
  const fields = (Array.isArray(playbook.fields) ? playbook.fields : []) as Record<string, unknown>[];
  const kept = fields.filter((f) => f.key !== "moved_budget");
  playbook.fields = step === undefined ? kept : [...kept, { key: "moved_budget", label: "Budget", stage: "optional", step, ...extra }];
  await db.update(agentVersions).set({ playbook: playbook as never }).where(eq(agentVersions.id, versionId));
}
const MOVED_SENTENCE = 'Calls cannot ask "Budget" in the step "Recommend" yet.';
const OPEN_SENTENCE = 'Calls cannot ask "Budget" in the step "Open" yet.';
const UNREADABLE_SENTENCE = 'Calls cannot ask "Budget" outside its usual step yet.';
/** Marks an added before-quote question "Must have" (raw JSON; `extra` overrides its keys), or removes it again (false). */
async function setMustHave(versionId: string, on: boolean, extra: Record<string, unknown> = {}) {
  const [v] = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
  const playbook = { ...(v.playbook as Record<string, unknown>) };
  const fields = (Array.isArray(playbook.fields) ? playbook.fields : []) as Record<string, unknown>[];
  const kept = fields.filter((f) => f.key !== "mh_sites");
  playbook.fields = on ? [...kept, { key: "mh_sites", label: "Number of sites", stage: "before_quote", ifNoAnswer: "must_have", ...extra }] : kept;
  await db.update(agentVersions).set({ playbook: playbook as never }).where(eq(agentVersions.id, versionId));
}
const MUST_HAVE_SENTENCE = 'Calls cannot use "Must have" for the question "Number of sites" yet.';
const callsOff = async () => (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0].voiceBuyerCallsOff;
const audits = async () => (await db.select().from(auditLog).where(and(eq(auditLog.accountId, account.id), eq(auditLog.action, "voice.buyer_calls_changed")))).length;
const actor = () => ({ userId: owner.id, actingAs: false });

beforeAll(async () => {
  tdb = await createTestDb();
  db = tdb.db;
  holder.db = db;
  [owner] = await db.insert(users).values({ clerkId: "o", email: "owner@p.test", firstName: "Owen", role: "user" }).returning();
  [admin] = await db.insert(users).values({ clerkId: "a", email: "admin@p.test", firstName: "Ada", role: "super_admin" }).returning();
  const p = parseCreateAccount({ tradeName: "Acme", market: "IL", languages: ["en", "he"], timezone: "Asia/Jerusalem", currency: "ILS", plan: "pilot", monthlySpendCap: "100", ownerName: "O", ownerEmail: "o@x.test" });
  if (!p.ok) throw new Error();
  const id = (await createAccount(db, actor(), p.value)).account.id;
  await seedCatalog(db, id, [{ sku: "SEAT-M", name: "User seat", unit: "seat", plainName: "user seat" }]);
  await seedPricing(db, id, [{ sku: "SEAT-M", oneTime: 10_000 }], { userId: owner.id });
  const { saveLegalSection } = await import("@/lib/orders/settings");
  await saveLegalSection(db, id, owner.id, { sectionKey: "sales_terms", title: "Sales terms", language: "en", body: "Terms" });
  await ensureDraftVersion(db, id);
  await publishDraftVersion(db, { userId: owner.id, actingAs: false }, id);
  await db.update(sellerAccounts).set({ status: "live", voiceBuyerCallsOff: false, allowSimulatedBuyers: true, contactHours: ALWAYS }).where(eq(sellerAccounts.id, id));
  [account] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, id));
  await db.insert(accountMembers).values({ accountId: id, userId: owner.id, role: "seller_admin" });
  holder.access = { account, user: owner, actingAs: false, role: "seller_admin" };
});
afterAll(async () => tdb.close());
afterEach(() => vi.unstubAllEnvs());

describe("the flow used in these tests", () => {
  it("BAD is refused by Voice with the sentence; OK is a flow calls run", () => {
    const bad = callRunsFlow(BAD);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reasons[0].message).toBe(BAD_SENTENCE);
    expect(callRunsFlow(OK)).toEqual({ ok: true });
    const bad3 = callRunsFlow(BAD3);
    expect(!bad3.ok && bad3.reasons.length).toBe(3);
    if (!bad3.ok) expect(bad3.reasons[0].message).toBe(BAD_SENTENCE);
  });
});

describe("A. turning buyer calls on re-checks the live version", () => {
  it("refused (typed, with the problems) while the live version stores a flow calls cannot run; nothing written, no audit", async () => {
    const live = await liveVersion();
    await setAccount({ voiceBuyerCallsOff: true });
    await setFlow(live.id, BAD);
    try {
      const before = await audits();
      const r = await setVoiceBuyerCalls(db, actor(), account.id, true);
      expect(r).toMatchObject({ ok: false, reason: "flow_not_on_calls" });
      if (!r.ok) expect(r.problems.map((p) => [p.code, p.message])).toEqual([["kind_not_on_calls", BAD_SENTENCE]]);
      expect(await callsOff()).toBe(true);
      expect(await audits()).toBe(before);
      // OFF is always allowed (audited as before).
      expect(await setVoiceBuyerCalls(db, actor(), account.id, false)).toEqual({ ok: true });
      expect(await audits()).toBe(before + 1);
      await setAccount({ voiceBuyerCallsOff: false });
      expect(await setVoiceBuyerCalls(db, actor(), account.id, false)).toEqual({ ok: true });
      expect(await callsOff()).toBe(true);
    } finally {
      await setFlow(live.id, undefined);
      await setAccount({ voiceBuyerCallsOff: false });
    }
  });

  it("allowed as before with no stored flow, the standard flow, or a flow calls can run", async () => {
    const live = await liveVersion();
    try {
      for (const flow of [undefined, { v: 1, steps: steps() }, OK]) {
        await setFlow(live.id, flow);
        await setAccount({ voiceBuyerCallsOff: true });
        const before = await audits();
        expect(await setVoiceBuyerCalls(db, actor(), account.id, true), JSON.stringify(flow)).toEqual({ ok: true });
        expect(await callsOff()).toBe(false);
        expect(await audits()).toBe(before + 1);
      }
    } finally {
      await setFlow(live.id, undefined);
      await setAccount({ voiceBuyerCallsOff: false });
    }
  });

  /** The buyer calls switch's <input> in the rendered page. */
  const callsSwitch = (html: string) => html.match(/<input[^>]*name="buyerCalls"[^>]*>/)?.[0] ?? "";
  const accountRow = async () => (await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id)))[0];

  it("the Settings form: refused, the other settings saved, the switch off again; the alert: lead-in, sentence, flow link, then \"Your other settings were saved.\"", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const live = await liveVersion();
    await setAccount({ voiceBuyerCallsOff: true });
    await setFlow(live.id, BAD);
    const voiceSettingsBefore = (await accountRow()).voiceSettings;
    expect(resolveRecordingSettings(voiceSettingsBefore)).toEqual({ recordCalls: true, recordingNotice: true, keepDays: 180 });
    try {
      // Calls ON (refused) with the other settings changed: recording off, its notice off, kept 30 days.
      const f = new FormData();
      f.set("slug", account.slug);
      f.set("buyerCalls", "on");
      f.set("recordingKeepDays", "30");
      const e = await saveVoiceBuyerCallsAction(f).catch((x: { url?: string }) => x);
      expect((e as { url?: string }).url).toBe(`/app/${account.slug}/settings?section=voice&error=flow_not_on_calls`);
      expect(await callsOff()).toBe(true);
      // "Your other settings were saved." is true: the recording settings of the same form are stored (and audited).
      const acc = await accountRow();
      expect(resolveRecordingSettings(acc.voiceSettings)).toEqual({ recordCalls: false, recordingNotice: false, keepDays: 30 });
      expect(await db.select().from(auditLog).where(and(eq(auditLog.accountId, account.id), eq(auditLog.action, "voice.recording_changed")))).not.toHaveLength(0);
      const html = renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }));
      // The page re-renders from the stored values: calls switch OFF again, the recording controls as saved.
      expect(callsSwitch(html)).toContain('data-voice-buyer-calls=""');
      expect(callsSwitch(html)).not.toContain("checked");
      expect(html).toMatch(/<input[^>]*name="recordCalls"[^>]*>/);
      expect(html.match(/<input[^>]*name="recordCalls"[^>]*>/)![0]).not.toContain("checked");
      expect(html).toMatch(/<option value="30" selected="">/);
      expect(html).toContain('data-voice-calls-refused="flow_not_on_calls"');
      expect(html).toContain('role="alert"');
      const link = `<a href="/app/${account.slug}/setup/playbook/flow">${t("voice.flow.open_flow")}</a>`;
      expect(html).toContain(`${t("settings.voice.calls_flow_refused").replace(/'/g, "&#x27;")} Calls cannot run the step &quot;Book a meeting&quot; yet. ${link} ${t("settings.voice.calls_flow_refused_saved")}</span>`);
      expect(t("settings.voice.calls_flow_refused_saved")).toBe("Your other settings were saved.");
      // One problem: no " (and n more)".
      expect(html).not.toContain("more)");
      expect(html).not.toContain(t("settings.voice.saved"));
      // More than one problem: " (and n more)" after the first sentence.
      await setFlow(live.id, BAD3);
      const html3 = renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }));
      expect(html3).toContain(`Calls cannot run the step &quot;Book a meeting&quot; yet. (and 2 more) ${link} ${t("settings.voice.calls_flow_refused_saved")}`);
      // The live version fixed meanwhile: no stale alert.
      await setFlow(live.id, OK);
      expect(renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }))).not.toContain("data-voice-calls-refused");
    } finally {
      await setFlow(live.id, undefined);
      await db.update(sellerAccounts).set({ voiceSettings: voiceSettingsBefore }).where(eq(sellerAccounts.id, account.id));
      await setAccount({ voiceBuyerCallsOff: false });
    }
  });
});

describe("B. a call never starts on a flow it cannot run", () => {
  async function newBuyer(name: string, start = true) {
    const made = await createSimulatedBuyer(db, actor(), { ...account, allowSimulatedBuyers: true }, { fullName: name, company: "Shop", language: "en", country: "IL" });
    if (!made.ok) throw new Error("buyer");
    let conversationId: string | null = null;
    if (start) {
      const started = await startSimulatorConversation(db, actor(), account.id, made.lead.id);
      if (!started.ok) throw new Error(`start ${started.reason}`);
      conversationId = started.conversationId;
    }
    const link = await resolveChatLink(db, made.token, NOW);
    if (!link) throw new Error("link");
    return { token: made.token, leadId: made.lead.id, conversationId, ctx: link.ctx };
  }

  it("the buyer gate checks the conversation's own version: refused with flow_not_on_calls, no session; shown to testers and staff only", async () => {
    expect(SHOWN_BLOCKS.has("flow_not_on_calls")).toBe(true);
    const b = await newBuyer("Pinned Buyer");
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, b.conversationId!));
    expect(await buyerVoiceGate(db, b.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
    await setFlow(conv.agentVersionId, BAD);
    try {
      const gate = await buyerVoiceGate(db, b.ctx, { env: SCRIPTED, now: NOW });
      expect(gate).toEqual({ ok: false, reason: "flow_not_on_calls" });
      expect(buyerVoiceState(gate, b.ctx.lead)).toEqual({ available: false, reason: "flow_not_on_calls" });
      const real = { ...b.ctx.lead, buyerRef: null, phone: "+972501234567" };
      expect(buyerVoiceState(gate, real)).toEqual({ available: false });
      expect(buyerVoiceState(gate, real, true)).toEqual({ available: false, reason: "flow_not_on_calls" });
      const r = await startBuyerVoiceCall(db, b.ctx, b.token, { deadlineSec: 270, env: SCRIPTED, now: NOW });
      expect(r).toEqual({ ok: false, reason: "unavailable", gate: "flow_not_on_calls" });
      expect(await db.select().from(voiceSessions).where(eq(voiceSessions.conversationId, conv.id))).toHaveLength(0);
      // A flow calls can run: as before.
      await setFlow(conv.agentVersionId, OK);
      expect(await buyerVoiceGate(db, b.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
    } finally {
      await setFlow(conv.agentVersionId, undefined);
    }
  });

  it("a chat not started yet: the live version's flow (the call would start the chat on it)", async () => {
    const b = await newBuyer("Not Started", false);
    const live = await liveVersion();
    expect(await buyerVoiceGate(db, b.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true, conversation: null });
    await setFlow(live.id, BAD);
    try {
      expect(await buyerVoiceGate(db, b.ctx, { env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "flow_not_on_calls" });
      expect(await startBuyerVoiceCall(db, b.ctx, b.token, { deadlineSec: 270, env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "unavailable", gate: "flow_not_on_calls" });
      expect(await db.select().from(conversations).where(eq(conversations.leadId, b.leadId))).toHaveLength(0);
    } finally {
      await setFlow(live.id, undefined);
    }
  });

  it("the chat page on a real buyer's chat: no button and no reason for the buyer; the message for the seller's staff", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const b = await newBuyer("Real Buyer");
    await db.update(leads).set({ buyerRef: null, phone: "+972501234568" }).where(eq(leads.id, b.leadId));
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, b.conversationId!));
    await setFlow(conv.agentVersionId, BAD);
    const get = async () => (await (await messagesRoute.GET(new Request(`https://app.example.com/chat/${b.token}/messages`), { params: Promise.resolve({ token: b.token }) })).json() as { voice: unknown }).voice;
    const { default: ChatPage } = await import("@/app/chat/[token]/page");
    const page = async () => renderToStaticMarkup(await ChatPage({ params: Promise.resolve({ token: b.token }) }));
    try {
      holder.clerkId = null;
      expect(await get()).toEqual({ available: false });
      expect(await page()).not.toContain("data-voice-why");
      holder.clerkId = "o";
      expect(await get()).toEqual({ available: false, reason: "flow_not_on_calls" });
      const html = await page();
      expect(html).toContain('data-voice-why="flow_not_on_calls"');
      expect(html).toContain(t("buyer.voice.why.flow_not_on_calls").replace(/'/g, "&#x27;"));
    } finally {
      holder.clerkId = null;
      await setFlow(conv.agentVersionId, undefined);
    }
  });

  describe("the test lab's Start call", () => {
    const asAdmin = () => { holder.access = { account, user: admin, actingAs: true, role: "platform_admin" }; };
    const testConvs = async () => (await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.accountId, account.id), eq(conversations.isTest, true)))).length;

    it("refuses with the reason sentence on a draft whose flow calls cannot run, before creating anything", async () => {
      vi.stubEnv("VOICE_REALTIME", "scripted");
      asAdmin();
      const draft = await ensureDraftVersion(db, account.id);
      await setFlow(draft.id, BAD);
      try {
        const before = await testConvs();
        expect(await startVoiceCallAction({ slug: account.slug })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: BAD_SENTENCE });
        expect(await startVoiceCallAction({ slug: account.slug, versionId: draft.id })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: BAD_SENTENCE });
        expect(await testConvs()).toBe(before);
        // More than one problem: the first sentence, then " (and n more)".
        await setFlow(draft.id, BAD3);
        expect(await startVoiceCallAction({ slug: account.slug })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: `${BAD_SENTENCE} (and 2 more)` });
        expect(await testConvs()).toBe(before);
        // The chosen live version (no stored flow): starts as today.
        const live = await liveVersion();
        const r = await startVoiceCallAction({ slug: account.slug, versionId: live.id });
        expect(r).toMatchObject({ ok: true, mode: "scripted" });
        await endMyVoiceCallAction({ slug: account.slug });
      } finally {
        await setFlow(draft.id, undefined);
        holder.access = { account, user: owner, actingAs: false, role: "seller_admin" };
      }
    });

    it("a flow calls can run starts as today", async () => {
      vi.stubEnv("VOICE_REALTIME", "scripted");
      asAdmin();
      const draft = await ensureDraftVersion(db, account.id);
      await setFlow(draft.id, OK);
      try {
        const r = await startVoiceCallAction({ slug: account.slug });
        expect(r).toMatchObject({ ok: true, mode: "scripted" });
        if (r.ok) expect((await db.select().from(conversations).where(eq(conversations.id, r.conversationId)))[0].agentVersionId).toBe(draft.id);
        await endMyVoiceCallAction({ slug: account.slug });
      } finally {
        await setFlow(draft.id, undefined);
        holder.access = { account, user: owner, actingAs: false, role: "seller_admin" };
      }
    });

    it("the call bar shows the sentence under its title, with a link to the flow", () => {
      const s = voiceReducer(INITIAL_SNAPSHOT, { type: "unavailable", reason: "flow_not_on_calls", detail: BAD_SENTENCE });
      const v = barView(s, Date.now(), { usageHref: "/u", flowHref: "/app/acme/setup/playbook/flow" });
      expect(v).toMatchObject({ state: "unavailable", title: t("voice.unavailable.title.flow"), sub: BAD_SENTENCE, action: { kind: "link", href: "/app/acme/setup/playbook/flow", label: t("voice.flow.open_flow") } });
      // Without a sentence: the general line.
      expect(barView(voiceReducer(INITIAL_SNAPSHOT, { type: "unavailable", reason: "flow_not_on_calls" }), Date.now()).sub).toBe(t("voice.unavailable.flow_not_on_calls"));
      // Another refusal after it does not keep the sentence.
      expect(barView(voiceReducer(s, { type: "unavailable", reason: "rate_limited" }), Date.now()).sub).toBe(t("voice.unavailable.rate_limited"));
    });
  });
});

describe("C. a playbook question moved out of its usual step", () => {
  it("the calls switch refuses while the live version has one (typed, the sentence), the Settings › Voice alert says it; without it as before", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const live = await liveVersion();
    await setAccount({ voiceBuyerCallsOff: true });
    await setMovedQuestion(live.id, "recommend");
    try {
      const before = await audits();
      const r = await setVoiceBuyerCalls(db, actor(), account.id, true);
      expect(r).toMatchObject({ ok: false, reason: "flow_not_on_calls" });
      if (!r.ok) expect(r.problems.map((p) => [p.code, p.message])).toEqual([["question_home_not_on_calls", MOVED_SENTENCE]]);
      expect(await callsOff()).toBe(true);
      expect(await audits()).toBe(before);
      const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id));
      const html = renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }));
      expect(html).toContain('data-voice-calls-refused="flow_not_on_calls"');
      expect(html).toContain("Calls cannot ask &quot;Budget&quot; in the step &quot;Recommend&quot; yet.");
      // With a flow calls cannot run as well: the flow's sentence first, then " (and 1 more)".
      await setFlow(live.id, BAD);
      const both = await setVoiceBuyerCalls(db, actor(), account.id, true);
      if (both.ok) throw new Error("expected a refusal");
      expect(both.problems.map((p) => p.code)).toEqual(["kind_not_on_calls", "question_home_not_on_calls"]);
      await setFlow(live.id, undefined);
      // The question back in its usual place: allowed as before.
      await setMovedQuestion(live.id, undefined);
      expect(await setVoiceBuyerCalls(db, actor(), account.id, true)).toEqual({ ok: true });
      expect(await callsOff()).toBe(false);
    } finally {
      await setFlow(live.id, undefined);
      await setMovedQuestion(live.id, undefined);
      await setAccount({ voiceBuyerCallsOff: false });
    }
  });

  it("the buyer gate refuses on the conversation's own version and on the live one for a chat not started yet", async () => {
    const made = await createSimulatedBuyer(db, actor(), { ...account, allowSimulatedBuyers: true }, { fullName: "Moved Buyer", company: "Shop", language: "en", country: "IL" });
    if (!made.ok) throw new Error("buyer");
    const live = await liveVersion();
    // Not started yet: the live version.
    let link = await resolveChatLink(db, made.token, NOW);
    expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true, conversation: null });
    await setMovedQuestion(live.id, "recommend");
    try {
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "flow_not_on_calls" });
      await setMovedQuestion(live.id, undefined);
      const started = await startSimulatorConversation(db, actor(), account.id, made.lead.id);
      if (!started.ok) throw new Error(`start ${started.reason}`);
      link = await resolveChatLink(db, made.token, NOW);
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, started.conversationId));
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
      // Pinned: the conversation's own version.
      await setMovedQuestion(conv.agentVersionId, "open");
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "flow_not_on_calls" });
      expect(await startBuyerVoiceCall(db, link!.ctx, made.token, { deadlineSec: 270, env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "unavailable", gate: "flow_not_on_calls" });
      expect(await db.select().from(voiceSessions).where(eq(voiceSessions.conversationId, conv.id))).toHaveLength(0);
      await setMovedQuestion(conv.agentVersionId, undefined);
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
    } finally {
      await setMovedQuestion(live.id, undefined);
    }
  });

  it("the test lab's Start call refuses on a draft or a chosen version with one, with the sentence, before creating anything; without it starts as today", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    holder.access = { account, user: admin, actingAs: true, role: "platform_admin" };
    const draft = await ensureDraftVersion(db, account.id);
    const live = await liveVersion();
    const testConvs = async () => (await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.accountId, account.id), eq(conversations.isTest, true)))).length;
    await setMovedQuestion(draft.id, "recommend");
    await setMovedQuestion(live.id, "open");
    try {
      const before = await testConvs();
      expect(await startVoiceCallAction({ slug: account.slug })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: MOVED_SENTENCE });
      expect(await startVoiceCallAction({ slug: account.slug, versionId: draft.id })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: MOVED_SENTENCE });
      expect(await startVoiceCallAction({ slug: account.slug, versionId: live.id })).toEqual({ ok: false, reason: "flow_not_on_calls", detail: OPEN_SENTENCE });
      expect(await testConvs()).toBe(before);
      await setMovedQuestion(draft.id, undefined);
      const r = await startVoiceCallAction({ slug: account.slug });
      expect(r).toMatchObject({ ok: true, mode: "scripted" });
      await endMyVoiceCallAction({ slug: account.slug });
    } finally {
      await setMovedQuestion(draft.id, undefined);
      await setMovedQuestion(live.id, undefined);
      holder.access = { account, user: owner, actingAs: false, role: "seller_admin" };
    }
  });
});

const asLabAdmin = () => { holder.access = { account, user: admin, actingAs: true, role: "platform_admin" }; };
const asOwner = () => { holder.access = { account, user: owner, actingAs: false, role: "seller_admin" }; };
/** Make live's reason for the live version's stored playbook (a company that takes calls). */
const makeLiveSays = async () => {
  const live = await liveVersion();
  const p = live.playbook as { flow?: unknown; fields?: unknown };
  return makeLiveCallsProblem({ flow: p.flow, fields: p.fields, voiceSettings: live.voiceSettings, takesCalls: true });
};
/** The three gates on the live version: the calls switch, the buyer gate (a chat not started yet), the test lab's Start call. */
async function gates(): Promise<{ calls: { ok: boolean; sentence?: string }; buyer: boolean; lab: { ok: boolean; detail?: string } }> {
  vi.stubEnv("VOICE_REALTIME", "scripted");
  const live = await liveVersion();
  await setAccount({ voiceBuyerCallsOff: true });
  const sw = await setVoiceBuyerCalls(db, actor(), account.id, true);
  await setAccount({ voiceBuyerCallsOff: false });
  const made = await createSimulatedBuyer(db, actor(), { ...account, allowSimulatedBuyers: true }, { fullName: `Gate ${Math.random()}`, company: "Shop", language: "en", country: "IL" });
  if (!made.ok) throw new Error("buyer");
  const link = await resolveChatLink(db, made.token, NOW);
  const gate = await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW });
  asLabAdmin();
  try {
    const r = await startVoiceCallAction({ slug: account.slug, versionId: live.id });
    if (r.ok) await endMyVoiceCallAction({ slug: account.slug });
    return {
      calls: sw.ok ? { ok: true } : { ok: false, sentence: "problems" in sw ? sw.problems[0]?.message : undefined },
      buyer: gate.ok,
      lab: r.ok ? { ok: true } : { ok: false, detail: "detail" in r ? r.detail : undefined },
    };
  } finally {
    asOwner();
  }
}

describe("C2. the gates agree with Make live on which questions are moved (and fail closed where it fails open)", () => {
  it("a `step` that is the question's default home (Understand): not moved; allowed at all three gates and at Make live", async () => {
    const live = await liveVersion();
    await setMovedQuestion(live.id, "understand");
    try {
      expect(await makeLiveSays()).toBeNull();
      expect(await gates()).toEqual({ calls: { ok: true }, buyer: true, lab: { ok: true } });
    } finally {
      await setMovedQuestion(live.id, undefined);
    }
  });

  it("a `step` the flow has no step for: not moved; allowed at all three gates and at Make live", async () => {
    const live = await liveVersion();
    await setMovedQuestion(live.id, "nowhere");
    try {
      expect(await makeLiveSays()).toBeNull();
      expect(await gates()).toEqual({ calls: { ok: true }, buyer: true, lab: { ok: true } });
    } finally {
      await setMovedQuestion(live.id, undefined);
    }
  });

  it("a truly moved question: refused at all three gates with exactly Make live's sentence", async () => {
    const live = await liveVersion();
    try {
      for (const [step, sentence] of [["recommend", MOVED_SENTENCE], ["open", OPEN_SENTENCE]] as const) {
        await setMovedQuestion(live.id, step);
        const said = await makeLiveSays();
        expect(said).toBe(sentence);
        expect(await gates()).toEqual({ calls: { ok: false, sentence: said }, buyer: false, lab: { ok: false, detail: said } });
      }
    } finally {
      await setMovedQuestion(live.id, undefined);
    }
  });

  it("a field with a `step` the gates cannot read (no stage): refused at all three gates (fails closed) while Make live allows it", async () => {
    const live = await liveVersion();
    await setMovedQuestion(live.id, "recommend", { stage: undefined });
    try {
      expect(await makeLiveSays()).toBeNull();
      expect(await gates()).toEqual({ calls: { ok: false, sentence: UNREADABLE_SENTENCE }, buyer: false, lab: { ok: false, detail: UNREADABLE_SENTENCE } });
    } finally {
      await setMovedQuestion(live.id, undefined);
    }
  });

  it("stored `fields` that is not a list but carries a `step`: the buyer gate's cheap read and the full read both refuse", async () => {
    const live = await liveVersion();
    const before = live.playbook;
    await db.update(agentVersions).set({ playbook: { ...(before as Record<string, unknown>), fields: { key: "b", label: "Budget", stage: "optional", step: "recommend" } } as never }).where(eq(agentVersions.id, live.id));
    try {
      expect(await gates()).toEqual({ calls: { ok: false, sentence: UNREADABLE_SENTENCE }, buyer: false, lab: { ok: false, detail: UNREADABLE_SENTENCE } });
      const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id));
      const html = renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }));
      expect(html).toContain("Calls cannot ask &quot;Budget&quot; outside its usual step yet.");
    } finally {
      await db.update(agentVersions).set({ playbook: before as never }).where(eq(agentVersions.id, live.id));
    }
  });
});

describe("D. a playbook question marked \"Must have\"", () => {
  it("the calls switch refuses while the live version has one (typed, the sentence; nothing written, no audit), the Settings › Voice alert says it; without it as before", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const live = await liveVersion();
    await setAccount({ voiceBuyerCallsOff: true });
    await setMustHave(live.id, true);
    try {
      const before = await audits();
      const r = await setVoiceBuyerCalls(db, actor(), account.id, true);
      expect(r).toMatchObject({ ok: false, reason: "flow_not_on_calls" });
      if (!r.ok) expect(r.problems.map((p) => [p.code, p.message])).toEqual([["must_have_not_on_calls", MUST_HAVE_SENTENCE]]);
      expect(await callsOff()).toBe(true);
      expect(await audits()).toBe(before);
      const [acc] = await db.select().from(sellerAccounts).where(eq(sellerAccounts.id, account.id));
      const html = renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }));
      expect(html).toContain('data-voice-calls-refused="flow_not_on_calls"');
      expect(html).toContain('role="alert"');
      expect(html).toContain(`${t("settings.voice.calls_flow_refused").replace(/'/g, "&#x27;")} Calls cannot use &quot;Must have&quot; for the question &quot;Number of sites&quot; yet. <a href="/app/${account.slug}/setup/playbook/flow">`);
      // With a flow calls cannot run and a moved question as well: flow, moved, must-have; the alert says " (and 2 more)".
      await setFlow(live.id, BAD);
      await setMovedQuestion(live.id, "recommend");
      const all = await setVoiceBuyerCalls(db, actor(), account.id, true);
      if (all.ok) throw new Error("expected a refusal");
      expect(all.problems.map((p) => p.code)).toEqual(["kind_not_on_calls", "question_home_not_on_calls", "must_have_not_on_calls"]);
      expect(renderToStaticMarkup(await VoiceSection({ account: acc, saved: false, error: "flow_not_on_calls" }))).toContain(`${BAD_SENTENCE.replace(/"/g, "&quot;")} (and 2 more)`);
      expect(await audits()).toBe(before);
      await setFlow(live.id, undefined);
      await setMovedQuestion(live.id, undefined);
      // "Quote on a stated assumption after two asks" (the default): allowed as before.
      await setMustHave(live.id, true, { ifNoAnswer: undefined });
      expect(await setVoiceBuyerCalls(db, actor(), account.id, true)).toEqual({ ok: true });
      expect(await callsOff()).toBe(false);
      expect(await audits()).toBe(before + 1);
    } finally {
      await setFlow(live.id, undefined);
      await setMovedQuestion(live.id, undefined);
      await setMustHave(live.id, false);
      await setAccount({ voiceBuyerCallsOff: false });
    }
  });

  it("the buyer gate's cheap read returns the marked field (and [] for a playbook with none)", async () => {
    const live = await liveVersion();
    expect((await versionFlowFacts(db, account.id, "live"))?.fields).toEqual([]);
    await setMustHave(live.id, true);
    try {
      expect((await versionFlowFacts(db, account.id, "live"))?.fields).toEqual([{ key: "mh_sites", label: "Number of sites", stage: "before_quote", ifNoAnswer: "must_have" }]);
      await setMovedQuestion(live.id, "recommend");
      expect(((await versionFlowFacts(db, account.id, { id: live.id }))?.fields as { key: string }[]).map((f) => f.key)).toEqual(["mh_sites", "moved_budget"]);
      await setMustHave(live.id, true, { ifNoAnswer: "assume" });
      expect(((await versionFlowFacts(db, account.id, "live"))?.fields as { key: string }[]).map((f) => f.key)).toEqual(["moved_budget"]);
    } finally {
      await setMovedQuestion(live.id, undefined);
      await setMustHave(live.id, false);
    }
  });

  it("the buyer gate refuses on the live version for a chat not started yet and on the conversation's own version", async () => {
    const made = await createSimulatedBuyer(db, actor(), { ...account, allowSimulatedBuyers: true }, { fullName: "Must Buyer", company: "Shop", language: "en", country: "IL" });
    if (!made.ok) throw new Error("buyer");
    const live = await liveVersion();
    let link = await resolveChatLink(db, made.token, NOW);
    expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true, conversation: null });
    await setMustHave(live.id, true);
    try {
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "flow_not_on_calls" });
      expect(await startBuyerVoiceCall(db, link!.ctx, made.token, { deadlineSec: 270, env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "unavailable", gate: "flow_not_on_calls" });
      expect(await db.select().from(conversations).where(eq(conversations.leadId, made.lead.id))).toHaveLength(0);
      await setMustHave(live.id, false);
      const started = await startSimulatorConversation(db, actor(), account.id, made.lead.id);
      if (!started.ok) throw new Error(`start ${started.reason}`);
      link = await resolveChatLink(db, made.token, NOW);
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, started.conversationId));
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
      // Pinned: the conversation's own version.
      await setMustHave(conv.agentVersionId, true);
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "flow_not_on_calls" });
      expect(await startBuyerVoiceCall(db, link!.ctx, made.token, { deadlineSec: 270, env: SCRIPTED, now: NOW })).toEqual({ ok: false, reason: "unavailable", gate: "flow_not_on_calls" });
      expect(await db.select().from(voiceSessions).where(eq(voiceSessions.conversationId, conv.id))).toHaveLength(0);
      await setMustHave(conv.agentVersionId, false);
      expect(await buyerVoiceGate(db, link!.ctx, { env: SCRIPTED, now: NOW })).toMatchObject({ ok: true });
    } finally {
      await setMustHave(live.id, false);
    }
  });

  it("the chat page on a real buyer's chat: no button and no reason for the buyer; the existing generic line for the seller's staff", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    const made = await createSimulatedBuyer(db, actor(), { ...account, allowSimulatedBuyers: true }, { fullName: "Real Must Buyer", company: "Shop", language: "en", country: "IL" });
    if (!made.ok) throw new Error("buyer");
    const started = await startSimulatorConversation(db, actor(), account.id, made.lead.id);
    if (!started.ok) throw new Error(`start ${started.reason}`);
    await db.update(leads).set({ buyerRef: null, phone: "+972501234569" }).where(eq(leads.id, made.lead.id));
    const [conv] = await db.select().from(conversations).where(eq(conversations.id, started.conversationId));
    await setMustHave(conv.agentVersionId, true);
    const get = async () => (await (await messagesRoute.GET(new Request(`https://app.example.com/chat/${made.token}/messages`), { params: Promise.resolve({ token: made.token }) })).json() as { voice: unknown }).voice;
    const { default: ChatPage } = await import("@/app/chat/[token]/page");
    const page = async () => renderToStaticMarkup(await ChatPage({ params: Promise.resolve({ token: made.token }) }));
    try {
      holder.clerkId = null;
      expect(await get()).toEqual({ available: false });
      const buyerHtml = await page();
      expect(buyerHtml).not.toContain("data-voice-why");
      expect(buyerHtml).not.toContain("Calls cannot use");
      holder.clerkId = "o";
      expect(await get()).toEqual({ available: false, reason: "flow_not_on_calls" });
      const html = await page();
      expect(html).toContain('data-voice-why="flow_not_on_calls"');
      expect(html).toContain(t("buyer.voice.why.flow_not_on_calls").replace(/'/g, "&#x27;"));
      expect(html).not.toContain("Calls cannot use");
    } finally {
      holder.clerkId = null;
      await setMustHave(conv.agentVersionId, false);
    }
  });

  it("the test lab's Start call refuses on a draft or a chosen version with one, with the sentence, before creating anything; the bar shows it; without it starts as today", async () => {
    vi.stubEnv("VOICE_REALTIME", "scripted");
    asLabAdmin();
    const draft = await ensureDraftVersion(db, account.id);
    const live = await liveVersion();
    const testConvs = async () => (await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.accountId, account.id), eq(conversations.isTest, true)))).length;
    await setMustHave(draft.id, true);
    await setMustHave(live.id, true);
    try {
      const before = await testConvs();
      const refused = { ok: false, reason: "flow_not_on_calls", detail: MUST_HAVE_SENTENCE };
      expect(await startVoiceCallAction({ slug: account.slug })).toEqual(refused);
      expect(await startVoiceCallAction({ slug: account.slug, versionId: draft.id })).toEqual(refused);
      expect(await startVoiceCallAction({ slug: account.slug, versionId: live.id })).toEqual(refused);
      expect(await testConvs()).toBe(before);
      const bar = barView(voiceReducer(INITIAL_SNAPSHOT, { type: "unavailable", reason: "flow_not_on_calls", detail: MUST_HAVE_SENTENCE }), Date.now(), { usageHref: "/u", flowHref: "/app/acme/setup/playbook/flow" });
      expect(bar).toMatchObject({ state: "unavailable", title: t("voice.unavailable.title.flow"), sub: MUST_HAVE_SENTENCE });
      await setMustHave(draft.id, false);
      const r = await startVoiceCallAction({ slug: account.slug });
      expect(r).toMatchObject({ ok: true, mode: "scripted" });
      await endMyVoiceCallAction({ slug: account.slug });
    } finally {
      await setMustHave(draft.id, false);
      await setMustHave(live.id, false);
      asOwner();
    }
  });

  it("the gates refuse exactly when Make live does, on a table of field sets (the texts are each their own)", async () => {
    const live = await liveVersion();
    const before = live.playbook;
    const fieldsNow = ((before as { fields?: unknown }).fields ?? []) as Record<string, unknown>[];
    const q = (extra: Record<string, unknown>) => ({ key: "mh_sites", label: "Number of sites", stage: "before_quote", ...extra });
    const TABLE: { name: string; fields: unknown; sentence: string | null; lab?: string }[] = [
      { name: "none marked", fields: fieldsNow, sentence: null },
      { name: "the default (assume)", fields: [...fieldsNow, q({ ifNoAnswer: "assume" })], sentence: null },
      { name: "must have", fields: [...fieldsNow, q({ ifNoAnswer: "must_have" })], sentence: MUST_HAVE_SENTENCE },
      { name: "two marked", fields: [...fieldsNow, q({ ifNoAnswer: "must_have" }), q({ key: "mh_2", label: "Seats", ifNoAnswer: "must_have" })], sentence: MUST_HAVE_SENTENCE, lab: `${MUST_HAVE_SENTENCE} (and 1 more)` },
      { name: "marked but not needed for the quote", fields: [...fieldsNow, q({ stage: "optional", ifNoAnswer: "must_have" })], sentence: null },
      { name: "marked, blank label", fields: [...fieldsNow, q({ label: " ", ifNoAnswer: "must_have" })], sentence: 'Calls cannot use "Must have" for the question "mh_sites" yet.' },
    ];
    try {
      for (const row of TABLE) {
        await db.update(agentVersions).set({ playbook: { ...(before as Record<string, unknown>), fields: row.fields } as never }).where(eq(agentVersions.id, live.id));
        const said = await makeLiveSays();
        expect(said !== null, row.name).toBe(row.sentence !== null);
        expect(await gates(), row.name).toEqual(row.sentence === null
          ? { calls: { ok: true }, buyer: true, lab: { ok: true } }
          : { calls: { ok: false, sentence: row.sentence }, buyer: false, lab: { ok: false, detail: row.lab ?? row.sentence } });
      }
    } finally {
      await db.update(agentVersions).set({ playbook: before as never }).where(eq(agentVersions.id, live.id));
    }
  });
});
